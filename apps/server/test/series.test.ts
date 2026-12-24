import { beforeAll, expect, it } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { addLocalDays, DEFAULT_SERIES_COPY, localDateOf, type CardSeries, type SeriesRule } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Card = { id: string; title: string; dueAt: string | null; dueHasTime: boolean; startAt: string | null; version: number; completedAt: string | null; seriesId?: string; occurrenceKey?: string; labelIds: string[]; checklistTotal: number; recurrence: unknown };

const rule = (r: Partial<SeriesRule>): SeriesRule => ({
  v: 1,
  mode: 'calendar',
  pattern: { freq: 'daily', interval: 1 },
  start: '2030-01-01',
  time: null,
  startOffsetDays: null,
  startTime: 'due',
  end: { type: 'never' },
  skips: [],
  leadDays: 7,
  catchUp: 'skip',
  targetColumnId: null,
  copy: DEFAULT_SERIES_COPY,
  ...r,
});

/** Prüfbericht 0.63, Paket 3: Serienmodell, Planer, Ausnahmen, Grenzen */
dbDescribe('Serien (0.66)', () => {
  let o: ReturnType<typeof client>;
  let v: ReturnType<typeof client>;
  let x: ReturnType<typeof client>;
  let board: string;
  let cols: { id: string; title: string }[];
  const today = () => localDateOf(new Date(), process.env.TZ!);
  const cards = async () => (await o.get<{ cards: Card[] }>(`/api/boards/${board}`)).data.cards;
  const byTitle = async (t: string) => (await cards()).filter((c) => c.title === t);
  const newCard = async (title: string) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: cols[0]!.id, title })).data;
  const complete = async (id: string) => {
    const c = (await o.get<Card>(`/api/cards/${id}`)).data;
    const r = await o.patch<Card>(`/api/cards/${id}`, { completed: true, expectedVersion: c.version });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
  };
  const createSeries = async (cardId: string, r: SeriesRule) => {
    const res = await o.post<CardSeries>(`/api/cards/${cardId}/series`, { rule: r });
    expect(res.status, JSON.stringify(res.data)).toBe(201);
    return res.data;
  };
  const planner = async (now?: Date) => (await import('../src/series.js')).runSeriesPlanner(now);

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const viewer = await createUser('viewer@example.com', { name: 'Vera' });
    const fremd = await createUser('fremd@example.com', { name: 'Fritz' });
    o = client(app, owner.cookie);
    v = client(app, viewer.cookie);
    x = client(app, fremd.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Serien', templateId: 'builtin:empty' })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'viewer@example.com', role: 'viewer' });
    cols = (await o.get<{ columns: { id: string; title: string }[] }>(`/api/boards/${board}`)).data.columns;
  });

  it('Kalenderart: Karte bekommt den ersten Termin (zweiter Montag), Schlüssel und Spiegel', async () => {
    const c = await newCard('Redaktionskonferenz');
    const s = await createSeries(c.id, rule({ pattern: { freq: 'monthly', interval: 1, monthMode: 'weekday', nth: 2, weekday: 1 }, start: '2030-11-01', time: '10:00', mode: 'calendarAfterCompletion' }));
    expect(s.status).toBe('active');
    expect(s.generated).toBe(1);
    const card = (await o.get<Card & { series: CardSeries }>(`/api/cards/${c.id}`)).data;
    expect(card.occurrenceKey).toBe('2030-11-11');
    expect(card.dueHasTime).toBe(true);
    expect(card.dueAt).toBe('2030-11-11T09:00:00.000Z'); // 10:00 MEZ
    expect(card.series.id).toBe(s.id);
    expect(card.recurrence).toMatchObject({ freq: 'monthly', basis: 'due' });
    await complete(c.id);
    const next = (await byTitle('Redaktionskonferenz')).find((k) => !k.completedAt)!;
    expect(next.occurrenceKey).toBe('2030-12-09');
    expect(next.dueAt).toBe('2030-12-09T09:00:00.000Z');
  });

  it('Nach Erledigung mit Ende nach Anzahl: genau eine offene Folgeaufgabe, danach Serienende', async () => {
    const c = await newCard('Gießen');
    await o.post(`/api/cards/${c.id}/checklist`, { text: 'Balkon' });
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion', pattern: { freq: 'weekly', interval: 2 }, end: { type: 'count', count: 2 } }));
    await complete(c.id);
    let open = (await byTitle('Gießen')).filter((k) => !k.completedAt);
    expect(open).toHaveLength(1);
    expect(open[0]!.occurrenceKey).toBe(addLocalDays(today(), 14));
    expect(open[0]!.checklistTotal).toBe(1);
    await complete(open[0]!.id);
    open = (await byTitle('Gießen')).filter((k) => !k.completedAt);
    expect(open).toHaveLength(0);
    expect((await o.get<CardSeries>(`/api/series/${s.id}`)).data.status).toBe('ended');
  });

  it('Doppeltes Erledigen und parallele Planer erzeugen kein Vorkommen doppelt', async () => {
    const c = await newCard('Täglich');
    const start = today();
    const s = await createSeries(c.id, rule({ start, leadDays: 3 }));
    expect((await o.get<Card>(`/api/cards/${c.id}`)).data.occurrenceKey).toBe(start);
    await Promise.all([planner(), planner(), planner()]);
    await planner();
    const all = await byTitle('Täglich');
    const keys = all.map((k) => k.occurrenceKey).sort();
    expect(keys).toEqual([0, 1, 2, 3].map((n) => addLocalDays(start, n)));
    // Erledigen erzeugt bei Kalenderplan nichts zusätzlich
    const ver = (await o.get<Card>(`/api/cards/${c.id}`)).data.version;
    await Promise.all(Array.from({ length: 3 }, () => o.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: ver })));
    expect(await byTitle('Täglich')).toHaveLength(4);
    expect((await o.get<CardSeries>(`/api/series/${s.id}`)).data.lastKey).toBe(addLocalDays(start, 3));
  });

  it('Regeländerung während der Planer läuft: kein Fehler, kein Doppel; Version steigt', async () => {
    const c = await newCard('Wöchentlich');
    const s = await createSeries(c.id, rule({ start: today(), pattern: { freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5, 6, 7] }, leadDays: 2 }));
    const [r] = await Promise.all([
      o.patch<CardSeries>(`/api/series/${s.id}`, { expectedVersion: s.version, rule: { ...s.rule, leadDays: 1 } }),
      planner(),
    ]);
    expect(r.status).toBe(200);
    expect(r.data.version).toBe(s.version + 1);
    const keys = (await byTitle('Wöchentlich')).map((k) => k.occurrenceKey);
    expect(new Set(keys).size).toBe(keys.length);
    // Veraltete Version → 409 mit aktuellem Stand
    const stale = await o.patch<{ series: CardSeries }>(`/api/series/${s.id}`, { expectedVersion: s.version, status: 'paused' });
    expect(stale.status).toBe(409);
    expect(stale.data.series.version).toBe(s.version + 1);
  });

  it('Verpasste Termine nach Ausfall: auslassen, nur letzten oder begrenzt nachholen', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const counts: Record<string, number> = {};
    for (const catchUp of ['skip', 'latest', 'limited'] as const) {
      const title = `Ausfall ${catchUp}`;
      const c = await newCard(title);
      const s = await createSeries(c.id, rule({ start: addLocalDays(today(), -10), leadDays: 0, catchUp }));
      // Server war 10 Tage aus: die Serie steht noch beim ersten Termin
      expect((await db.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, s.id)))[0]!.lastKey).toBe(addLocalDays(today(), -10));
      await planner();
      await planner();
      counts[catchUp] = (await byTitle(title)).length - 1;
      expect((await byTitle(title)).some((k) => k.occurrenceKey === today())).toBe(true);
    }
    expect(counts).toEqual({ skip: 1, latest: 2, limited: 4 });
  });

  it('Auslassen eines Vorkommens: Karte archiviert, Termin als Ausnahme, nächste Karte entsteht', async () => {
    const c = await newCard('Bericht');
    const s = await createSeries(c.id, rule({ mode: 'calendarAfterCompletion', pattern: { freq: 'monthly', interval: 1, monthMode: 'day', day: 31, missingDay: 'skip' }, start: '2031-01-01' }));
    expect((await o.get<Card>(`/api/cards/${c.id}`)).data.occurrenceKey).toBe('2031-01-31');
    const r = await o.post<{ series: CardSeries; nextCardId: string }>(`/api/series/${s.id}/skip-card`, { cardId: c.id });
    expect(r.status).toBe(200);
    expect(r.data.series.rule.skips).toEqual(['2031-01-31']);
    const next = (await o.get<Card>(`/api/cards/${r.data.nextCardId}`)).data;
    expect(next.occurrenceKey).toBe('2031-03-31'); // Februar ohne 31. entfällt
    expect((await o.get<{ archivedAt: string | null }>(`/api/cards/${c.id}`)).data.archivedAt).not.toBeNull();
  });

  it('Pausieren: Erledigen erzeugt nichts; Fortsetzen legt das nächste Vorkommen an', async () => {
    const c = await newCard('Pause');
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion', pattern: { freq: 'daily', interval: 3 } }));
    const p = await o.patch<CardSeries>(`/api/series/${s.id}`, { expectedVersion: s.version, status: 'paused' });
    expect(p.data.status).toBe('paused');
    await complete(c.id);
    expect((await byTitle('Pause')).filter((k) => !k.completedAt)).toHaveLength(0);
    const r = await o.patch<CardSeries>(`/api/series/${s.id}`, { expectedVersion: p.data.version, status: 'active' });
    expect(r.data.status).toBe('active');
    expect((await byTitle('Pause')).filter((k) => !k.completedAt).map((k) => k.occurrenceKey)).toEqual([addLocalDays(today(), 3)]);
  });

  it('Gelöschte Zielspalte: Serie sichtbar gesperrt, nach Korrektur geht es weiter', async () => {
    const extra = (await o.post<{ id: string }>(`/api/boards/${board}/columns`, { title: 'Ziel' })).data;
    const c = await newCard('Zielspalte');
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion', targetColumnId: extra.id }));
    expect((await o.del(`/api/columns/${extra.id}`)).status).toBeLessThan(300);
    await complete(c.id);
    const blocked = (await o.get<CardSeries>(`/api/series/${s.id}`)).data;
    expect(blocked.status).toBe('blocked');
    expect(blocked.statusReason).toContain('Zielspalte');
    expect((await byTitle('Zielspalte')).filter((k) => !k.completedAt)).toHaveLength(0);
    // Ungültige Zielspalte wird beim Speichern abgelehnt
    expect((await o.patch(`/api/series/${s.id}`, { expectedVersion: blocked.version, rule: { ...blocked.rule, targetColumnId: extra.id } })).status).toBe(400);
    const fixed = await o.patch<CardSeries>(`/api/series/${s.id}`, { expectedVersion: blocked.version, rule: { ...blocked.rule, targetColumnId: null }, status: 'active' });
    expect(fixed.data.status).toBe('active');
    expect((await byTitle('Zielspalte')).filter((k) => !k.completedAt)).toHaveLength(1);
  });

  it('Rechte: Lesende dürfen ansehen, nicht ändern; Fremde sehen nichts', async () => {
    const c = await newCard('Rechte');
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion' }));
    expect((await v.get(`/api/series/${s.id}`)).status).toBe(200);
    expect((await v.patch(`/api/series/${s.id}`, { expectedVersion: s.version, status: 'paused' })).status).toBe(403);
    expect((await v.post(`/api/cards/${c.id}/series`, { rule: s.rule })).status).toBe(403);
    expect((await x.get(`/api/series/${s.id}`)).status).toBe(404);
    expect((await o.post(`/api/cards/${c.id}/series`, { rule: { ...s.rule, mode: 'calendar', pattern: { freq: 'weekly', interval: 1, weekdays: [] } } })).status).toBe(400);
  });

  it('Inhalt: „Diese und künftige“ übernimmt die Karte als Vorlage; Labels gibt es nur, solange sie existieren', async () => {
    const c = await newCard('Vorlage alt');
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion' }));
    const ver = (await o.get<Card>(`/api/cards/${c.id}`)).data.version;
    await o.patch(`/api/cards/${c.id}`, { title: 'Vorlage neu', expectedVersion: ver });
    expect((await o.post(`/api/series/${s.id}/template-from-card`, { cardId: c.id })).status).toBe(200);
    await complete(c.id);
    const open = (await cards()).filter((k) => k.seriesId === s.id && !k.completedAt);
    expect(open.map((k) => k.title)).toEqual(['Vorlage neu']);
  });

  it('Übergang: Karte mit bisheriger Wiederholung ohne Serie wird beim Start übernommen', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const c = await newCard('Altbestand');
    await db
      .update(schema.card)
      .set({ recurrence: { freq: 'monthly', interval: 1, basis: 'due', anchorDay: 31 }, dueAt: new Date('2031-05-31T00:00:00.000Z'), dueHasTime: false })
      .where(eq(schema.card.id, c.id));
    const { migrateLegacyRecurrence } = await import('../src/series.js');
    expect(await migrateLegacyRecurrence()).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(schema.card).where(and(eq(schema.card.id, c.id), isNull(schema.card.archivedAt)));
    expect(row!.seriesId).not.toBeNull();
    expect(row!.dueAt!.toISOString()).toBe('2031-05-31T00:00:00.000Z'); // Termine bleiben
    const [s] = await db.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, row!.seriesId!));
    expect(s!.rule.mode).toBe('calendarAfterCompletion');
    expect(s!.rule.pattern).toMatchObject({ freq: 'monthly', day: 31 });
    await complete(c.id);
    expect((await byTitle('Altbestand')).find((k) => !k.completedAt)!.dueAt).toBe('2031-06-30T00:00:00.000Z');
  });

  it('0.69: Wochenende und Feiertage – Frist auf den nächsten Arbeitstag, Schlüssel bleibt das Musterdatum', async () => {
    const c = await newCard('Monatserster');
    const s = await createSeries(
      c.id,
      rule({
        mode: 'calendarAfterCompletion',
        pattern: { freq: 'monthly', interval: 1, monthMode: 'day', day: 1, missingDay: 'last' },
        start: '2031-11-01',
        adjust: { weekends: true, holidays: 'DE-BW', mode: 'after' },
      }),
    );
    const first = (await o.get<Card>(`/api/cards/${c.id}`)).data;
    expect(first.occurrenceKey).toBe('2031-11-01');
    expect(first.dueAt).toBe('2031-11-03T00:00:00.000Z'); // Sa Allerheiligen, So → Mo
    await complete(c.id);
    let open = (await byTitle('Monatserster')).filter((k) => !k.completedAt);
    expect(open.map((k) => [k.occurrenceKey, k.dueAt])).toEqual([['2031-12-01', '2031-12-01T00:00:00.000Z']]);
    await complete(open[0]!.id);
    open = (await byTitle('Monatserster')).filter((k) => !k.completedAt);
    expect(open.map((k) => [k.occurrenceKey, k.dueAt])).toEqual([['2032-01-01', '2032-01-02T00:00:00.000Z']]);
    expect((await o.patch(`/api/series/${s.id}`, { expectedVersion: s.version, rule: { ...s.rule, adjust: { weekends: true, holidays: 'DE-XX', mode: 'after' } } })).status).toBe(400);
  });

  it('0.76 (S01): Abstand nach Erledigung – zwei Abschlüsse am selben Tag ergeben zwei Folgen; Wiederöffnen nie eine zusätzliche', async () => {
    const c = await newCard('Gießen täglich');
    const s = await createSeries(
      c.id,
      rule({ mode: 'afterCompletion', pattern: { freq: 'daily', interval: 1 }, end: { type: 'count', count: 4 }, adjust: { weekends: true, holidays: null, mode: 'after' } }),
    );
    await complete(c.id);
    let all = await byTitle('Gießen täglich');
    let open = all.filter((k) => !k.completedAt);
    expect(open).toHaveLength(1);
    const b = open[0]!;
    // vorzeitig am selben Tag erledigen → dritte Karte (gleicher Termin, eigene Folge)
    await complete(b.id);
    all = await byTitle('Gießen täglich');
    open = all.filter((k) => !k.completedAt);
    expect(all).toHaveLength(3);
    expect(open).toHaveLength(1);
    expect(open[0]!.occurrenceKey).toBe(b.occurrenceKey);
    expect(open[0]!.dueAt).toBe(b.dueAt);
    // Wiederöffnen und erneut Erledigen der zweiten Karte: keine weitere Folge, solange eine offen ist …
    let cur = (await o.get<Card>(`/api/cards/${b.id}`)).data;
    await o.patch(`/api/cards/${b.id}`, { completed: false, expectedVersion: cur.version });
    await complete(b.id);
    expect(await byTitle('Gießen täglich')).toHaveLength(3);
    // … und auch nicht, wenn die Folge schon erledigt ist (dieselbe Vorgängerkarte erzeugt höchstens eine Folge)
    const third = open[0]!;
    await complete(third.id);
    expect(await byTitle('Gießen täglich')).toHaveLength(4);
    cur = (await o.get<Card>(`/api/cards/${b.id}`)).data;
    await o.patch(`/api/cards/${b.id}`, { completed: false, expectedVersion: cur.version });
    await complete(b.id);
    all = await byTitle('Gießen täglich');
    expect(all).toHaveLength(4);
    // Grenze 4 erreicht: die vierte erledigen beendet die Serie
    const fourth = all.find((k) => !k.completedAt)!;
    await complete(fourth.id);
    expect(await byTitle('Gießen täglich')).toHaveLength(4);
    const dto = (await o.get<CardSeries>(`/api/series/${s.id}`)).data;
    expect(dto.status).toBe('ended');
    expect(dto.generated).toBe(4);
  });

  it('0.76 (S01): Gleichzeitiges Erledigen derselben Karte ergibt genau eine Folge; stehende Serie lässt sich fortsetzen', async () => {
    const c = await newCard('Parallel');
    const s = await createSeries(c.id, rule({ mode: 'afterCompletion', pattern: { freq: 'daily', interval: 2 } }));
    const ver = (await o.get<Card>(`/api/cards/${c.id}`)).data.version;
    await Promise.all(Array.from({ length: 3 }, () => o.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: ver })));
    let open = (await byTitle('Parallel')).filter((k) => !k.completedAt);
    expect(open).toHaveLength(1);
    // Stehende Serie (z. B. aus älterem Stand): offene Karte direkt in der Datenbank erledigen, ohne Folge
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.card).set({ completedAt: new Date() }).where(eq(schema.card.id, open[0]!.id));
    let dto = (await o.get<CardSeries>(`/api/series/${s.id}`)).data;
    expect(dto).toMatchObject({ status: 'active', openCards: 0 });
    expect((await v.post(`/api/series/${s.id}/continue`, {})).status).toBe(403);
    const r = await o.post<{ nextCardId: string | null }>(`/api/series/${s.id}/continue`, {});
    expect(r.status).toBe(200);
    expect(r.data.nextCardId).toBeTruthy();
    open = (await byTitle('Parallel')).filter((k) => !k.completedAt);
    expect(open.map((k) => k.occurrenceKey)).toEqual([addLocalDays(today(), 2)]);
    // Zweiter Aufruf bei offener Karte legt nichts an
    expect((await o.post<{ nextCardId: string | null }>(`/api/series/${s.id}/continue`, {})).data.nextCardId).toBeNull();
    dto = (await o.get<CardSeries>(`/api/series/${s.id}`)).data;
    expect(dto.openCards).toBe(1);
  });

  it('0.76 (S02): Erzeugte Karte und Vorschau rechnen gleich – Freitag + 1 Tag → Montag', async () => {
    const { afterCompletionNext } = await import('@kaba/shared');
    const r = rule({ mode: 'afterCompletion', pattern: { freq: 'daily', interval: 1 }, adjust: { weekends: true, holidays: null, mode: 'after' } });
    const { nextAfterCompletion } = await import('../src/series.js');
    // Fester Zeitpunkt: Freitag, 23.10.2026, 15:00 Berlin
    const now = new Date('2026-10-23T13:00:00Z');
    const key = nextAfterCompletion({ rule: r, lastKey: null, generated: 1, timeZone: 'Europe/Berlin' }, null, now)!;
    const preview = afterCompletionNext(r, '2026-10-23');
    expect(key).toBe(preview.key);
    const { occurrenceDates } = await import('@kaba/shared');
    expect(occurrenceDates(r, key, 'Europe/Berlin').due.iso.slice(0, 10)).toBe(preview.day);
    expect(preview).toEqual({ key: '2026-10-24', day: '2026-10-26', reason: 'Samstag' });
  });
});

