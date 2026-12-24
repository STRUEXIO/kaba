import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type B = { id: string; favorite?: boolean };

dbDescribe('Favoriten am Konto', () => {
  let o: ReturnType<typeof client>;
  let f: ReturnType<typeof client>;
  let d: ReturnType<typeof client>;
  let boardId: string;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true })).cookie);
    f = client(app, (await createUser('fremd@example.com')).cookie);
    d = client(app, (await createUser('dritt@example.com')).cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Lieblingsboard' })).data.id;
    await o.post(`/api/boards/${boardId}/members`, { email: 'fremd@example.com', role: 'viewer' });
  });

  it('Favorit gilt nur für die eigene Person', async () => {
    expect((await f.put(`/api/boards/${boardId}/favorite`, { favorite: true })).status).toBe(200);
    expect((await f.get<B[]>('/api/boards')).data.find((b) => b.id === boardId)?.favorite).toBe(true);
    expect((await o.get<B[]>('/api/boards')).data.find((b) => b.id === boardId)?.favorite).toBe(false);
    await f.put(`/api/boards/${boardId}/favorite`, { favorite: false });
    expect((await f.get<B[]>('/api/boards')).data.find((b) => b.id === boardId)?.favorite).toBe(false);
  });

  it('Ohne Mitgliedschaft kein Favorit', async () => {
    expect((await d.put(`/api/boards/${boardId}/favorite`, { favorite: true })).status).toBe(404);
  });
});
