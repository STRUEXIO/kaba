import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Abhängigkeiten', () => {
  let o: ReturnType<typeof client>;
  let boardId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Plan' })).data.id;
    const col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    for (const t of ['A', 'B', 'C']) ids[t] = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: t })).data.id;
    const other = (await o.post<{ id: string }>('/api/boards', { title: 'Anderes' })).data.id;
    const ocol = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${other}`)).data.columns[0]!.id;
    ids.X = (await o.post<{ id: string }>(`/api/boards/${other}/cards`, { columnId: ocol, title: 'X' })).data.id;
  });

  it('setzen, im Snapshot sichtbar, im Verlauf', async () => {
    const r = await o.put<{ dependsOn: string[] }>(`/api/cards/${ids.B}/dependencies`, { ids: [ids.A] });
    expect(r.status).toBe(200);
    expect(r.data.dependsOn).toEqual([ids.A]);
    const snap = await o.get<{ cards: { id: string; dependsOn: string[] }[] }>(`/api/boards/${boardId}`);
    expect(snap.data.cards.find((c) => c.id === ids.B)!.dependsOn).toEqual([ids.A]);
    const act = await o.get<{ type: string; data: { added: string[] } }[]>(`/api/cards/${ids.B}/activity`);
    expect(act.data.find((a) => a.type === 'dependency')!.data.added).toEqual(['A']);
  });

  it('keine Kreise – auch nicht über Umwege', async () => {
    expect((await o.put(`/api/cards/${ids.A}/dependencies`, { ids: [ids.B] })).status).toBe(400);
    expect((await o.put(`/api/cards/${ids.C}/dependencies`, { ids: [ids.B] })).status).toBe(200);
    const r = await o.put<{ error: string }>(`/api/cards/${ids.A}/dependencies`, { ids: [ids.C] });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/Kreis/);
    // Selbstbezug wird ignoriert
    expect((await o.put<{ dependsOn: string[] }>(`/api/cards/${ids.A}/dependencies`, { ids: [ids.A] })).data.dependsOn).toEqual([]);
  });

  it('nur im selben Board; Entfernen geht', async () => {
    expect((await o.put(`/api/cards/${ids.A}/dependencies`, { ids: [ids.X] })).status).toBe(400);
    expect((await o.put<{ dependsOn: string[] }>(`/api/cards/${ids.B}/dependencies`, { ids: [] })).data.dependsOn).toEqual([]);
  });
});
