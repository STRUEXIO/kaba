import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/** 0.106: Frist gleich beim Anlegen („… bis Freitag“ im Titel) */
dbDescribe('Karte mit Frist anlegen (0.106)', () => {
  let o: ReturnType<typeof client>;
  let board: string;
  let cols: { id: string }[];
  type Card = { id: string; title: string; dueAt: string | null; dueHasTime: boolean };
  const add = (body: Record<string, unknown>) => o.post<Card>(`/api/boards/${board}/cards`, { columnId: cols[0]!.id, title: 'Angebot', ...body });

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('o@example.com', { first: true, name: 'Olga' })).cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Vertrieb' })).data.id;
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns;
  });

  it('ganztägig, mit Uhrzeit und ohne Frist', async () => {
    expect((await add({ dueAt: '2026-12-25T00:00:00.000Z' })).data).toMatchObject({ title: 'Angebot', dueAt: '2026-12-25T00:00:00.000Z', dueHasTime: false });
    expect((await add({ dueAt: '2026-12-25T13:00:00.000Z', dueHasTime: true })).data).toMatchObject({ dueAt: '2026-12-25T13:00:00.000Z', dueHasTime: true });
    expect((await add({})).data).toMatchObject({ dueAt: null, dueHasTime: false });
    expect((await add({ dueAt: '0001-01-01T00:00:00.000Z' })).status).toBe(400);
  });

  it('geht vor der Frist der Kartenvorlage', async () => {
    const t = await o.post<{ id: string }>(`/api/boards/${board}/card-templates`, { name: 'Standard', data: { title: 'Vorlage', dueInDays: 3 } });
    expect(t.status).toBeLessThan(300);
    expect((await add({ templateId: t.data.id, dueAt: '2027-03-05T00:00:00.000Z' })).data.dueAt).toBe('2027-03-05T00:00:00.000Z');
    expect((await add({ templateId: t.data.id })).data.dueAt).not.toBeNull();
  });

  it('Spaltenregel „Frist vorhanden“ ist beim Anlegen schon erfüllt', async () => {
    const gate = { when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'set' }] }, ownerOverride: false, message: null };
    expect((await o.patch(`/api/columns/${cols[1]!.id}`, { entryGate: gate })).status).toBeLessThan(300);
    expect((await add({ columnId: cols[1]!.id })).status).toBe(422);
    expect((await add({ columnId: cols[1]!.id, dueAt: '2026-12-25T00:00:00.000Z' })).status).toBe(201);
  });
});
