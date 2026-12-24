import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Snap = {
  columns: { id: string; title: string }[];
  labels: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string; completedAt: string | null; assigneeIds: string[]; labelIds: string[]; dueAt: string | null }[];
  cardTemplates: { id: string; name: string }[];
};

dbDescribe('Vorlagen und Automationen', () => {
  let o: ReturnType<typeof client>;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let snap: Snap;
  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const card = (id: string) => snap.cards.find((c) => c.id === id);
  const autos = async () => (await o.get<{ automations: { name: string; runCount: number; lastError: string | null; id: string }[] }>(`/api/boards/${boardId}/automations`)).data.automations;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    owner = await createUser('owner@example.com', { first: true });
    o = client(app, owner.cookie);
    const b = await o.post<{ id: string }>('/api/boards', { title: 'Projekt', templateId: 'builtin:project' });
    boardId = b.data.id;
    await refresh();
  });

  it('Board aus Vorlage: Spalten, Regeln, Labels, Kartenvorlage, Automationen', async () => {
    expect(snap.columns.map((c) => c.title)).toEqual(['Ideen', 'Geplant', 'In Arbeit', 'Prüfung', 'Erledigt']);
    expect(snap.labels.map((l) => l.name)).toContain('Wichtig');
    expect(snap.cardTemplates.map((t) => t.name)).toEqual(['Aufgabe', 'Meilenstein', 'Risiko', 'Zulieferung']);
    expect((await autos()).map((a) => a.name)).toHaveLength(5);
  });

  it('Kartenvorlage: Checkliste, Beschreibung, Zuständigkeit', async () => {
    const c = await o.post<{ id: string; assigneeIds: string[]; checklistTotal: number }>(`/api/boards/${boardId}/cards`, {
      columnId: col('Ideen'),
      title: 'Aus Vorlage',
      templateId: snap.cardTemplates[0]!.id,
    });
    expect(c.data.assigneeIds).toEqual([owner.id]);
    expect(c.data.checklistTotal).toBe(3);
  });

  it('Verschieben nach „Erledigt“ hakt ab – schon in der Antwort', async () => {
    const c = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col('Ideen'), title: 'Fertig machen' })).data;
    const res = await o.post<{ cards: { id: string; completedAt: string | null }[] }>(`/api/cards/${c.id}/move`, {
      columnId: col('Erledigt'),
      beforeId: null,
      afterId: null,
      // 0.83: „Erledigt“ verlangt eine Freigabe – Besitzer*innen übergehen mit Begründung
      override: { reason: 'Test' },
    });
    expect(res.data.cards.find((x) => x.id === c.id)?.completedAt).not.toBeNull();
    const a = (await autos()).find((x) => x.name === 'Erledigt-Spalte hakt ab')!;
    expect(a.runCount).toBe(1);
  });

  it('Kette: Checkliste komplett → Prüfung; In Arbeit → mir zuweisen', async () => {
    const c = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col('Ideen'), title: 'Kette' })).data;
    await o.post(`/api/cards/${c.id}/move`, { columnId: col('In Arbeit'), beforeId: null, afterId: null });
    await refresh();
    expect(card(c.id)!.assigneeIds).toEqual([owner.id]);
    const item = (await o.post<{ id: string }>(`/api/cards/${c.id}/checklist`, { text: 'Einziger Punkt' })).data;
    await o.patch(`/api/checklist/${item.id}`, { done: true });
    await refresh();
    expect(card(c.id)!.columnId).toBe(col('Prüfung'));
  });

  it('Keine Endlosschleife: A→B und B→A', async () => {
    await o.post(`/api/boards/${boardId}/automations`, {
      name: 'Ping',
      trigger: { type: 'moved', columnId: col('Ideen') },
      actions: [{ type: 'move', columnId: col('Geplant'), placement: 'bottom' }],
    });
    await o.post(`/api/boards/${boardId}/automations`, {
      name: 'Pong',
      trigger: { type: 'moved', columnId: col('Geplant') },
      actions: [{ type: 'move', columnId: col('Ideen'), placement: 'bottom' }],
    });
    const c = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col('Prüfung'), title: 'Schleife' })).data;
    const res = await o.post(`/api/cards/${c.id}/move`, { columnId: col('Ideen'), beforeId: null, afterId: null });
    expect(res.status).toBe(200);
    const list = await autos();
    expect(list.find((a) => a.name === 'Ping')!.runCount).toBe(1);
    expect(list.find((a) => a.name === 'Pong')!.runCount).toBe(1);
    for (const a of list.filter((x) => x.name === 'Ping' || x.name === 'Pong')) await o.del(`/api/automations/${a.id}`);
  });

  it('Direkte Selbstschleife wird beim Anlegen abgelehnt', async () => {
    const r = await o.post(`/api/boards/${boardId}/automations`, {
      name: 'Kreis',
      trigger: { type: 'moved', columnId: col('Ideen') },
      actions: [{ type: 'move', columnId: col('Ideen'), placement: 'top' }],
    });
    expect(r.status).toBe(400);
  });

  it('Fehlschlagende Regel: Änderung der Person bleibt, Fehler steht an der Regel', async () => {
    const label = (await o.post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Temp', color: 'blue' })).data;
    const a = (await o.post<{ id: string }>(`/api/boards/${boardId}/automations`, {
      name: 'Label setzen',
      trigger: { type: 'moved', columnId: col('Geplant') },
      actions: [{ type: 'addLabel', labelId: label.id }],
    })).data;
    await o.del(`/api/labels/${label.id}`);
    const c = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col('Ideen'), title: 'Trotzdem' })).data;
    const res = await o.post(`/api/cards/${c.id}/move`, { columnId: col('Geplant'), beforeId: null, afterId: null });
    expect(res.status).toBe(200);
    await refresh();
    expect(card(c.id)!.columnId).toBe(col('Geplant'));
    expect((await autos()).find((x) => x.id === a.id)!.lastError).toMatch(/Label/);
    await o.del(`/api/automations/${a.id}`);
  });

  it('Überfällig: einmal je Frist', async () => {
    const wichtig = snap.labels.find((l) => l.name === 'Wichtig')!.id;
    await o.post(`/api/boards/${boardId}/automations`, {
      name: 'Überfällig markieren',
      trigger: { type: 'overdue' },
      actions: [{ type: 'addLabel', labelId: wichtig }],
    });
    const c = (await o.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col('Geplant'), title: 'Zu spät' })).data;
    await o.patch(`/api/cards/${c.id}`, { dueAt: '2020-01-01T00:00:00.000Z', dueHasTime: false, expectedVersion: c.version });
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    // Fenster „letzte 30 Tage“: Frist auf gestern setzen
    const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await db.update(schema.card).set({ dueAt: new Date(`${y}T00:00:00.000Z`) }).where(eq(schema.card.id, c.id));
    const { scanOverdueAutomations } = await import('../src/automation.js');
    await scanOverdueAutomations();
    await scanOverdueAutomations();
    await refresh();
    expect(card(c.id)!.labelIds).toContain(wichtig);
    expect((await autos()).find((x) => x.name === 'Überfällig markieren')!.runCount).toBe(1);
  });

  it('Board als Vorlage speichern und daraus anlegen (IDs neu zugeordnet)', async () => {
    const t = await o.post<{ id: string; automationCount: number }>(`/api/boards/${boardId}/save-as-template`, { name: 'Unser Projekt', includeCards: true });
    expect(t.status).toBe(201);
    expect(t.data.automationCount).toBeGreaterThanOrEqual(3);
    const b2 = (await o.post<{ id: string }>('/api/boards', { title: 'Projekt 2', templateId: t.data.id, withCards: true })).data;
    const s2 = (await o.get<Snap>(`/api/boards/${b2.id}`)).data;
    expect(s2.cards.length).toBeGreaterThan(3);
    const a2 = (await o.get<{ automations: { trigger: { columnId?: string } }[] }>(`/api/boards/${b2.id}/automations`)).data.automations;
    const colIds = new Set(s2.columns.map((c) => c.id));
    for (const a of a2) if (a.trigger.columnId) expect(colIds.has(a.trigger.columnId)).toBe(true);
    // und die Regel greift im neuen Board
    const c = (await o.post<{ id: string }>(`/api/boards/${b2.id}/cards`, { columnId: s2.columns[0]!.id, title: 'Neu' })).data;
    const res = await o.post<{ cards: { id: string; completedAt: string | null }[] }>(`/api/cards/${c.id}/move`, {
      columnId: s2.columns.find((x) => x.title === 'Erledigt')!.id,
      beforeId: null,
      afterId: null,
      override: { reason: 'Test' },
    });
    expect(res.data.cards.find((x) => x.id === c.id)?.completedAt).not.toBeNull();
    const list = (await o.get<{ id: string; name: string }[]>('/api/templates')).data;
    expect(list.map((x) => x.name)).toContain('Unser Projekt');
  });
});
