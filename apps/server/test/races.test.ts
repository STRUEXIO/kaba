import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Snap = { columns: { id: string }[]; cards: { id: string; title: string; completedAt: string | null; version: number }[] };

dbDescribe('Automationen: Parallelität und große Mengen (N01, N02)', () => {
  let o: ReturnType<typeof client>;
  let ownerId: string;
  const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    ownerId = owner.id;
    o = client(app, owner.cookie);
  });

  async function boardWith(title: string, actions: unknown[], triggers: unknown[]) {
    const id = (await o.post<{ id: string }>('/api/boards', { title })).data.id;
    for (const [i, trigger] of triggers.entries()) await o.post(`/api/boards/${id}/automations`, { name: `Regel ${i}`, trigger, actions });
    const col = (await o.get<Snap>(`/api/boards/${id}`)).data.columns[0]!.id;
    return { id, col };
  }

  it('N02: Überfällig-Regel, Checklisten-Regel und Person erledigen gleichzeitig – genau ein Nachfolger', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { eq, and, isNull } = await import('drizzle-orm');
    const { scanOverdueAutomations } = await import('../src/automation.js');
    const b = await boardWith('Wiederkehrend', [{ type: 'complete' }], [{ type: 'overdue' }, { type: 'checklistDone' }]);
    for (let round = 0; round < 8; round++) {
      const title = `Wöchentlich ${round}`;
      const c = (await o.post<{ id: string; version: number }>(`/api/boards/${b.id}/cards`, { columnId: b.col, title })).data;
      await o.patch(`/api/cards/${c.id}`, { recurrence: { freq: 'weekly', interval: 1, basis: 'due' } });
      const item = (await o.post<{ id: string }>(`/api/cards/${c.id}/checklist`, { text: 'Punkt' })).data;
      await db.update(schema.card).set({ dueAt: new Date(`${yesterday()}T00:00:00.000Z`), dueHasTime: false }).where(eq(schema.card.id, c.id));
      const [fresh] = await db.select().from(schema.card).where(eq(schema.card.id, c.id));
      await Promise.all([
        scanOverdueAutomations(),
        o.patch(`/api/checklist/${item.id}`, { done: true }),
        o.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: fresh!.version }),
      ]);
      const same = await db
        .select()
        .from(schema.card)
        .where(and(eq(schema.card.boardId, b.id), eq(schema.card.title, title), isNull(schema.card.archivedAt)));
      expect(same.filter((x) => x.completedAt)).toHaveLength(1);
      expect(same.filter((x) => !x.completedAt), `Runde ${round}`).toHaveLength(1);
      const original = same.find((x) => x.id === c.id)!;
      // Kein verlorener Versionsschritt: genau ein Übergang offen → erledigt
      const completions = await db
        .select()
        .from(schema.cardActivity)
        .where(and(eq(schema.cardActivity.cardId, c.id), eq(schema.cardActivity.type, 'completed')));
      expect(completions).toHaveLength(1);
      expect(original.version).toBe(fresh!.version + 1);
    }
  });

  it('N02: Terminänderung durch Person und Automation gleichzeitig – keine verlorene Version', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    const b = await boardWith('Termine', [{ type: 'setDue', days: 3 }], [{ type: 'checklistDone' }]);
    const c = (await o.post<{ id: string; version: number }>(`/api/boards/${b.id}/cards`, { columnId: b.col, title: 'Termin' })).data;
    const item = (await o.post<{ id: string }>(`/api/cards/${c.id}/checklist`, { text: 'x' })).data;
    const [cur] = await db.select().from(schema.card).where(eq(schema.card.id, c.id));
    const [, manual] = await Promise.all([
      o.patch(`/api/checklist/${item.id}`, { done: true }),
      o.patch<{ version?: number }>(`/api/cards/${c.id}`, { title: 'Termin neu', expectedVersion: cur!.version }),
    ]);
    const [after] = await db.select().from(schema.card).where(eq(schema.card.id, c.id));
    // Beide Änderungen zählen: Automation +1, Titel +1 (sofern der Titel nicht als Konflikt abgewiesen wurde)
    const titleOk = manual.status === 200;
    expect(after!.version).toBe(cur!.version + 1 + (titleOk ? 1 : 0));
    expect(after!.dueAt).not.toBeNull();
  });

  it('N01: 450 überfällige Karten in drei Boards – jede Regel genau einmal je Frist', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { inArray, sql } = await import('drizzle-orm');
    const { keysBetween } = await import('@kaba/shared');
    const { scanOverdueAutomations } = await import('../src/automation.js');
    const boards = [];
    for (let i = 0; i < 3; i++) boards.push(await boardWith(`Viele ${i}`, [{ type: 'notify', text: 'Überfällig' }], [{ type: 'overdue' }]));
    // Ein Board mit Regel, deren Bedingung nie passt: darf die anderen nicht blockieren
    const label = (await o.post<{ id: string }>(`/api/boards/${boards[0]!.id}/labels`, { name: 'nie', color: 'red' })).data.id;
    await o.post(`/api/boards/${boards[0]!.id}/automations`, {
      name: 'Nie passend',
      trigger: { type: 'overdue' },
      conditions: [{ type: 'hasLabel', labelId: label }],
      actions: [{ type: 'notify', text: 'x' }],
    });
    const due = new Date(`${yesterday()}T00:00:00.000Z`);
    const ids: string[] = [];
    for (const b of boards) {
      const keys = keysBetween(null, null, 150);
      const rows = await db
        .insert(schema.card)
        .values(keys.map((position, i) => ({ boardId: b.id, columnId: b.col, position, title: `Alt ${i}`, dueAt: due, dueHasTime: false, createdBy: ownerId })))
        .returning({ id: schema.card.id });
      ids.push(...rows.map((r) => r.id));
    }
    const first = await scanOverdueAutomations();
    expect(first).toBeGreaterThanOrEqual(450);
    const runs = await db
      .select({ card: schema.automationRun.cardId, n: sql<number>`count(*)::int` })
      .from(schema.automationRun)
      .where(inArray(schema.automationRun.cardId, ids))
      .groupBy(schema.automationRun.cardId);
    expect(runs).toHaveLength(450);
    // Board 0 hat zwei Regeln, von denen nur eine passt → je Karte genau ein Lauf
    expect(runs.every((r) => r.n === 1)).toBe(true);
    // Weitere Durchläufe: nichts Neues für die erledigten Kombinationen, keine doppelten Läufe
    await scanOverdueAutomations();
    await scanOverdueAutomations();
    const again = await db.select({ n: sql<number>`count(*)::int` }).from(schema.automationRun).where(inArray(schema.automationRun.cardId, ids));
    expect(again[0]!.n).toBe(450);
    // Lasttest mit 450 Karten: auf langsameren Maschinen knapp über 20 s
  }, 60_000);
});
