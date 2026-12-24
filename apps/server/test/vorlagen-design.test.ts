import { beforeAll, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { addLocalDays, TEMPLATE_CATALOG, type BoardSnapshot } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/** Prüfbericht 0.63, Paket 4: neue Design-Vorlagen, Stichtag, Abhängigkeiten, Formularentwurf, Vorlagenfassung */
dbDescribe('Vorlagen Design & Medien (0.67)', () => {
  let o: ReturnType<typeof client>;
  const snap = async (id: string) => (await o.get<BoardSnapshot>(`/api/boards/${id}`)).data;
  const create = async (templateId: string, extra: Record<string, unknown> = {}) => {
    const r = await o.post<{ id: string; sourceTemplate: { id: string; version: number } | null }>('/api/boards', { title: templateId, templateId, withCards: true, ...extra });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
  });

  it('Grafik: Felder, Labels, Formularentwurf (nicht veröffentlicht), Quelle und Fassung', async () => {
    const b = await create('builtin:graphic');
    expect(b.sourceTemplate).toEqual({ id: 'builtin:graphic', version: 2 });
    const s = await snap(b.id);
    expect(s.board.sourceTemplate).toEqual({ id: 'builtin:graphic', version: 2 });
    expect(s.columns.map((c) => c.title)).toEqual(['Anfrage', 'Briefing', 'Gestaltung', 'Interne Prüfung', 'Kundenfreigabe', 'Fertig']);
    expect(s.fields.map((f) => f.name)).toContain('Freigabe');
    const forms = (await o.get<{ forms: { title: string; status: string }[] }>(`/api/boards/${b.id}/forms`)).data.forms;
    expect(forms.map((f) => [f.title, f.status])).toEqual([['Gestaltungsauftrag', 'draft']]);
    // Formularvorlage hat keine doppelten Labels/Felder angelegt
    expect(s.labels.filter((l) => l.name === 'Druck')).toHaveLength(1);
    expect(s.fields.filter((f) => f.name === 'Wunschtermin')).toHaveLength(1);
    const plakat = s.cards.find((c) => c.title === 'Plakat Sommerfest')!;
    const format = s.fields.find((f) => f.name === 'Format / Abmessungen')!;
    expect(plakat.custom[format.id]).toBe('A3');
  });

  it('Grafik: Freigabe ist eine ausdrückliche Entscheidung – erst „Freigegeben“ schließt ab', async () => {
    const b = await create('builtin:graphic');
    let s = await snap(b.id);
    const card = s.cards.find((c) => c.title === 'Präsentation Jahresversammlung')!;
    const freigabe = s.fields.find((f) => f.name === 'Freigabe')!;
    expect(card.completedAt).toBeNull();
    const r = await o.put(`/api/cards/${card.id}/fields`, { fieldId: freigabe.id, value: 'freigegeben' });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    s = await snap(b.id);
    const after = s.cards.find((c) => c.id === card.id)!;
    expect(s.columns.find((c) => c.id === after.columnId)!.title).toBe('Fertig');
    expect(after.completedAt).not.toBeNull();
    // „Änderungen gewünscht“ schickt zurück und markiert Korrektur
    const flyer = s.cards.find((c) => c.title === 'Flyer Kursangebot')!;
    await o.put(`/api/cards/${flyer.id}/fields`, { fieldId: freigabe.id, value: 'aenderungen' });
    s = await snap(b.id);
    const f2 = s.cards.find((c) => c.id === flyer.id)!;
    expect(s.columns.find((c) => c.id === f2.columnId)!.title).toBe('Gestaltung');
    expect(f2.labelIds).toContain(s.labels.find((l) => l.name === 'Korrektur')!.id);
  });

  it('Go-to-Market: Fristen ab Launchdatum, Abhängigkeiten zwischen den Karten; ohne Datum keine Fristen', async () => {
    const launch = '2031-03-17';
    const b = await create('builtin:gotomarket', { setupDate: launch });
    const s = await snap(b.id);
    const due = (t: string) => s.cards.find((c) => c.title === t)!.dueAt;
    expect(due('Launch')).toBe(`${launch}T00:00:00.000Z`);
    expect(due('Landingpage')).toBe(`${addLocalDays(launch, -14)}T00:00:00.000Z`);
    expect(due('Erfolgskontrolle nach 30 Tagen')).toBe(`${addLocalDays(launch, 30)}T00:00:00.000Z`);
    const launchCard = s.cards.find((c) => c.title === 'Launch')!;
    expect(launchCard.dependsOn).toHaveLength(4);
    const without = await snap((await create('builtin:gotomarket')).id);
    expect(without.cards.every((c) => c.dueAt === null)).toBe(true);
    expect(without.cards.find((c) => c.title === 'Launch')!.dependsOn).toHaveLength(4);
    expect((await o.post('/api/boards', { title: 'x', templateId: 'builtin:gotomarket', setupDate: '31.03.2031' })).status).toBe(400);
  });

  it('Newsletter: „Verschickt“ hält den Versand fest, verschickt aber nichts', async () => {
    const b = await create('builtin:newsletter');
    const s = await snap(b.id);
    const card = s.cards.find((c) => c.title === 'Newsletter November')!;
    const versand = s.fields.find((f) => f.name === 'Versand')!;
    expect(card.custom[versand.id]).toBe('test');
    const target = s.columns.find((c) => c.title === 'Verschickt')!;
    expect((await o.post(`/api/cards/${card.id}/move`, { columnId: target.id, beforeId: null, afterId: null })).status).toBe(200);
    const after = (await snap(b.id)).cards.find((c) => c.id === card.id)!;
    expect(after.custom[versand.id]).toBe('verschickt');
    expect(after.completedAt).not.toBeNull();
  });

  it('Keine Vorlage verändert beim Einrichten ihre Beispielkarten durch Regeln', async () => {
    const { db, schema } = await import('../src/db/index.js');
    for (const t of TEMPLATE_CATALOG) {
      const b = await create(t.id, { setupDate: t.data.setup ? '2031-01-15' : undefined });
      const s = await snap(b.id);
      expect(s.cards.length, t.id).toBe(t.data.cards?.length ?? 0);
      const rules = await db.select({ id: schema.automation.id }).from(schema.automation).where(eq(schema.automation.boardId, b.id));
      if (rules.length) {
        const runs = await db.select().from(schema.automationRun).where(inArray(schema.automationRun.automationId, rules.map((r) => r.id)));
        expect(runs, t.id).toHaveLength(0);
      }
      // Labels der Beispielkarten entsprechen genau der Vorlage
      for (const [i, c] of (t.data.cards ?? []).entries()) {
        const card = s.cards.filter((x) => x.title === c.title)[0];
        expect(card, `${t.id} #${i}`).toBeTruthy();
        expect(card!.labelIds.length, `${t.id}: ${c.title}`).toBe(new Set(c.labelIds ?? []).size);
        expect(!!card!.completedAt, `${t.id}: ${c.title}`).toBe(false);
      }
    }
  }, 120_000);

  it('0.70: Ansichten und Boardübersicht aus der Vorlage – Verweise aufgelöst, übertragbar per KaBa-Datei', async () => {
    const b = await create('builtin:graphic');
    const s = await snap(b.id);
    const shared = s.views.filter((v) => v.shared);
    expect(shared.map((v) => v.name)).toEqual(['Meine Aufträge', 'Dringend', 'Prüfbereit']);
    const dringend = s.labels.find((l) => l.name === 'Dringend')!.id;
    expect(shared.find((v) => v.name === 'Dringend')!.config.filter.labels).toEqual([dringend]);
    expect(shared.find((v) => v.name === 'Meine Aufträge')!.config.filter.assignees).toEqual(['me']);
    const dash = (await o.get<{ widgets: { id: string; type: string; title: string | null; filter: { assignees?: string[] } }[] }>(`/api/boards/${b.id}/dashboard`)).data;
    expect(dash.widgets.map((w) => w.type)).toEqual(['deadlines', 'tasks', 'blocked', 'flow']);
    expect(dash.widgets.every((w) => !w.id.startsWith('tplw'))).toBe(true);
    expect(dash.widgets[1]!.filter.assignees).toEqual(['none']);
    // Export → Import: Ansichten und Übersicht kommen mit, Labels neu zugeordnet
    const file = (await (await o.raw('GET', `/api/boards/${b.id}/export`)).json()) as { template: { views?: { name: string; config: { filter: { labels?: string[] } } }[]; overview?: { widgets: unknown[] } } };
    expect(file.template.views?.find((v) => v.name === 'Dringend')!.config.filter.labels).toEqual(['label:2']);
    expect(file.template.overview?.widgets).toHaveLength(4);
    const r = await o.post<{ id: string }>('/api/import/kaba', { file, title: 'Grafik (Kopie)', withCards: false });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const s2 = await snap(r.data.id);
    const dringend2 = s2.labels.find((l) => l.name === 'Dringend')!.id;
    expect(s2.views.find((v) => v.name === 'Dringend')!.config.filter.labels).toEqual([dringend2]);
    expect((await o.get<{ widgets: unknown[] }>(`/api/boards/${r.data.id}/dashboard`)).data.widgets).toHaveLength(4);
  });
});
