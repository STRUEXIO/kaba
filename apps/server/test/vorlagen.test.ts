import { beforeAll, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCsvImport, parseTableImport, parseTextImport, readXlsx, TEMPLATE_CATALOG, type BoardTemplateSummary, type KabaBoardFile } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = {
  board: { title: string; description: string | null };
  columns: { id: string; title: string; wipLimit: number | null }[];
  labels: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string; labelIds: string[]; dueAt: string | null; dueHasTime: boolean; completedAt: string | null; checklistTotal: number; recurrence: unknown }[];
};

dbDescribe('Neues Board: Vorlagen und Import (0.29)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Owner' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
  });

  it('Katalog mit Kategorien, Vorschau und Merkmalen', async () => {
    const r = await client(app, owner.cookie).get<BoardTemplateSummary[]>('/api/templates');
    expect(r.status).toBe(200);
    const builtin = r.data.filter((t) => t.builtIn);
    expect(builtin.length).toBe(TEMPLATE_CATALOG.length + 1);
    const household = builtin.find((t) => t.id === 'builtin:household')!;
    expect(household.category).toBe('persoenlich');
    expect(household.color).toMatch(/^#/);
    expect(household.preview.columns[0]!.cards.some((c) => c.recurring)).toBe(true);
    expect(household.preview.columns[0]!.total).toBeGreaterThan(0);
  });

  it('jede mitgelieferte Vorlage lässt sich mit Beispielkarten anlegen', async () => {
    const o = client(app, owner.cookie);
    for (const t of [{ id: 'builtin:empty' }, ...TEMPLATE_CATALOG]) {
      const r = await o.post<{ id: string }>('/api/boards', { title: `T ${t.id}`, templateId: t.id, withCards: true });
      expect(r.status, t.id).toBe(201);
    }
    const r = await o.post<{ id: string }>('/api/boards', { title: 'Haushalt', templateId: 'builtin:household', withCards: true });
    const snap = (await o.get<Snap>(`/api/boards/${r.data.id}`)).data;
    expect(snap.cards.find((c) => c.title === 'Müll rausbringen')!.recurrence).toMatchObject({ freq: 'weekly' });
  });

  it('Aufgaben als Text: Spalten, Labels, ganztägige Frist, Herkunft im Verlauf', async () => {
    const o = client(app, owner.cookie);
    const { plan } = parseTextImport('## Offen\n- Flyer #Werbung @3.11.2030\n  [x] Text\n  [ ] Bild\n## Fertig\n[x] Raum gebucht');
    const r = await o.post<{ boardId: string; cards: number }>('/api/import/plan', { plan, title: 'Aus Text', source: 'text' });
    expect(r.status).toBe(201);
    expect(r.data.cards).toBe(2);
    const snap = (await o.get<Snap>(`/api/boards/${r.data.boardId}`)).data;
    expect(snap.columns.map((c) => c.title)).toEqual(['Offen', 'Fertig']);
    const flyer = snap.cards.find((c) => c.title === 'Flyer')!;
    expect(flyer.dueAt).toBe('2030-11-03T00:00:00.000Z');
    expect(flyer.dueHasTime).toBe(false);
    expect(flyer.checklistTotal).toBe(2);
    expect(flyer.labelIds).toHaveLength(1);
    expect(snap.cards.find((c) => c.title === 'Raum gebucht')!.completedAt).not.toBeNull();
    const act = await o.get<{ items: { type: string; data: { source?: string } }[] } | { type: string; data: { source?: string } }[]>(`/api/cards/${flyer.id}/activity`);
    expect(JSON.stringify(act.data)).toContain('einer Textliste');
  });

  it('CSV: Plan wird geprüft', async () => {
    const o = client(app, owner.cookie);
    const { plan } = parseCsvImport('Titel;Status\nA;Offen\nB;Fertig');
    expect((await o.post('/api/import/plan', { plan, title: 'CSV', source: 'csv' })).status).toBe(201);
    // Verweis auf unbekannte Spalte
    const bad = { ...plan, cards: [{ ...plan.cards[0]!, columnKey: 'nix' }] };
    expect((await o.post('/api/import/plan', { plan: bad, title: 'CSV', source: 'csv' })).status).toBe(400);
    // Personen müssen im Plan stehen
    const people = { ...plan, cards: [{ ...plan.cards[0]!, memberKeys: ['x'] }] };
    expect((await o.post('/api/import/plan', { plan: people, title: 'CSV', source: 'csv' })).status).toBe(400);
  });

  it('Spaltenfarben (0.49): Vorlage färbt „Erledigt“ grün, ändern per PATCH, als Vorlage gespeichert', async () => {
    const o = client(app, owner.cookie);
    const id = (await o.post<{ id: string }>('/api/boards', { title: 'Farbig', templateId: 'builtin:empty' })).data.id;
    let snap = (await o.get<{ columns: { id: string; title: string; color: string | null }[] }>(`/api/boards/${id}`)).data;
    expect(snap.columns.find((c) => c.title === 'Erledigt')!.color).toBe('green');
    const first = snap.columns[0]!;
    expect(first.color).toBeNull();
    expect((await o.patch(`/api/columns/${first.id}`, { color: 'blue' })).status).toBe(200);
    expect((await o.patch(`/api/columns/${first.id}`, { color: 'türkis' })).status).toBe(400);
    snap = (await o.get<typeof snap>(`/api/boards/${id}`)).data;
    expect(snap.columns[0]!.color).toBe('blue');
    const file = (await (await o.raw('GET', `/api/boards/${id}/export`)).json()) as KabaBoardFile;
    expect(file.template.columns[0]!.color).toBe('blue');
    // 0.51: Markenfarbe und eigene Farbe
    expect((await o.patch(`/api/columns/${first.id}`, { color: 'brand' })).status).toBe(200);
    expect((await o.patch(`/api/columns/${first.id}`, { color: '#ABCDEF' })).status).toBe(200);
    snap = (await o.get<typeof snap>(`/api/boards/${id}`)).data;
    expect(snap.columns[0]!.color).toBe('#abcdef');
    expect((await o.patch(`/api/columns/${first.id}`, { color: '#abc' })).status).toBe(400);
    expect((await o.patch(`/api/columns/${first.id}`, { color: 'url(x)' })).status).toBe(400);
    expect((await o.patch(`/api/columns/${first.id}`, { color: null })).status).toBe(200);
    snap = (await o.get<typeof snap>(`/api/boards/${id}`)).data;
    expect(snap.columns[0]!.color).toBeNull();
  });

  it('Planner-Excel (0.47): Priorität, Erledigt, Personen zuordnen, nicht Zugeordnete in der Beschreibung', async () => {
    const o = client(app, owner.cookie);
    const xlsx = readFileSync(new URL('../../../packages/shared/src/fixtures/planner-beispiel.xlsx', import.meta.url));
    const [sheet] = await readXlsx(xlsx);
    const { plan } = parseTableImport(sheet!.rows);
    const anna = plan.members.find((m) => m.name === 'Anna Ängström')!.key;
    // Fremde Personen (kein gemeinsames Board) lassen sich nicht zuordnen
    expect((await o.post('/api/import/plan', { plan, title: 'Planner', source: 'planner', memberMap: { [anna]: fremd.id } })).status).toBe(400);
    const r = await o.post<{ boardId: string; cards: number }>('/api/import/plan', { plan, title: 'Planner', source: 'planner', memberMap: { [anna]: owner.id } });
    expect(r.status).toBe(201);
    const snap = (await o.get<Snap & { cards: { priority: number; assigneeIds: string[] }[] }>(`/api/boards/${r.data.boardId}`)).data;
    expect(snap.columns.map((c) => c.title)).toEqual(['Planung', 'Einkauf', 'Werbung']);
    const buehne = snap.cards.find((c) => c.title === 'Bühne buchen')!;
    expect(buehne.priority).toBe(3);
    expect(buehne.assigneeIds).toEqual([owner.id]);
    expect(buehne.checklistTotal).toBe(2);
    expect(snap.cards.find((c) => c.title === 'Termin festlegen')!.completedAt).not.toBeNull();
    const detail = (await o.get<{ description: string | null }>(`/api/cards/${buehne.id}`)).data;
    expect(detail.description).toContain('Große Bühne');
    expect(detail.description).toContain('Zuständig laut Import:</strong> Ben Becker');
    const act = await o.get(`/api/cards/${buehne.id}/activity`);
    expect(JSON.stringify(act.data)).toContain('Microsoft Planner');
  });

  it('KaBa-Datei: Export und Import übertragen Struktur, Regeln und Karten', async () => {
    const o = client(app, owner.cookie);
    const src = (await o.post<{ id: string }>('/api/boards', { title: 'Projekt', templateId: 'builtin:project', withCards: true })).data.id;
    const res = await o.raw('GET', `/api/boards/${src}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('Projekt.kaba.json');
    const file = (await res.json()) as KabaBoardFile;
    expect(file.format).toBe('kaba-board');
    expect(file.template.automations!.length).toBe(5);

    // Fremde dürfen nicht exportieren
    expect((await client(app, fremd.cookie).raw('GET', `/api/boards/${src}/export`)).status).toBe(404);

    // Regel mit bestimmter Person wird beim Import entfernt, „wer verschiebt“ bleibt
    file.template.automations!.push({ name: 'Fremde Person', trigger: { type: 'completed' }, actions: [{ type: 'assign', userId: 'jemand-anderes' }] });
    const r = await o.post<{ id: string }>('/api/import/kaba', { file, title: 'Projekt (Kopie)', withCards: true });
    expect(r.status).toBe(201);
    const snap = (await o.get<Snap>(`/api/boards/${r.data.id}`)).data;
    expect(snap.columns.map((c) => c.title)).toEqual(['Ideen', 'Geplant', 'In Arbeit', 'Prüfung', 'Erledigt']);
    expect(snap.columns[2]!.wipLimit).toBe(5);
    expect(snap.cards.length).toBe(file.template.cards!.length);
    const autos = (await o.get<{ automations: { name: string }[] }>(`/api/boards/${r.data.id}/automations`)).data.automations;
    expect(autos.map((a) => a.name).sort()).toEqual(['Arbeitsbeginn: mir zuweisen', 'Checkliste fertig → prüfbereit', 'Freigegeben → Erledigt', 'Erledigt-Spalte hakt ab', 'Abgelehnt → zurück in Arbeit'].sort());
    // 0.83: verbindliche Regel und Freigabefeld kommen mit
    expect((snap.columns[4] as { entryGate?: unknown }).entryGate).toBeTruthy();

    // Ungültige Verweise → 400 statt Serverfehler
    const broken = structuredClone(file);
    broken.template.automations = [{ name: 'Kaputt', trigger: { type: 'moved', columnId: 'col:42' }, actions: [{ type: 'complete' }] }];
    expect((await o.post('/api/import/kaba', { file: broken, title: 'X' })).status).toBe(400);
    expect((await o.post('/api/import/kaba', { file: { ...file, format: 'trello' }, title: 'X' })).status).toBe(400);
  });
});
