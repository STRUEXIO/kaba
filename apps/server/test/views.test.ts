import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Gespeicherte Ansichten', () => {
  let o: ReturnType<typeof client>;
  let viewer: ReturnType<typeof client>;
  let boardId: string;
  const config = { filter: { assignees: ['me'], due: ['overdue'] }, sort: 'due', density: 'compact' };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    const v = await createUser('viewer@example.com');
    o = client(app, owner.cookie);
    viewer = client(app, v.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'V' })).data.id;
    await o.post(`/api/boards/${boardId}/members`, { email: 'viewer@example.com', role: 'viewer' });
  });

  it('eigene Ansicht bleibt privat, geteilte sehen alle', async () => {
    const mine = await viewer.post<{ id: string; shared: boolean }>(`/api/boards/${boardId}/views`, { name: 'Meins', shared: false, config });
    expect(mine.status).toBe(201);
    expect(mine.data.shared).toBe(false);
    const shared = await o.post<{ id: string }>(`/api/boards/${boardId}/views`, { name: 'Team', shared: true, config });
    expect(shared.status).toBe(201);

    const forOwner = (await o.get<{ views: { name: string }[] }>(`/api/boards/${boardId}`)).data.views.map((v) => v.name);
    const forViewer = (await viewer.get<{ views: { name: string }[] }>(`/api/boards/${boardId}`)).data.views.map((v) => v.name);
    expect(forOwner).toEqual(['Team']);
    expect(forViewer).toEqual(['Meins', 'Team']);

    // Ereignisse nur für geteilte Ansichten
    const { eventsAfter } = await import('../src/events.js');
    const types = (await eventsAfter(boardId, 0)).filter((e) => e.type.startsWith('view.')).map((e) => e.entityId);
    expect(types).toEqual([shared.data.id]);
  });

  it('Betrachter dürfen keine geteilten Ansichten anlegen oder ändern; fremde private Ansichten sind unsichtbar', async () => {
    expect((await viewer.post(`/api/boards/${boardId}/views`, { name: 'X', shared: true, config })).status).toBe(403);
    const team = (await viewer.get<{ views: { id: string; name: string }[] }>(`/api/boards/${boardId}`)).data.views.find((v) => v.name === 'Team')!;
    expect((await viewer.patch(`/api/views/${team.id}`, { name: 'Gekapert' })).status).toBe(403);
    const mine = (await viewer.get<{ views: { id: string; name: string }[] }>(`/api/boards/${boardId}`)).data.views.find((v) => v.name === 'Meins')!;
    expect((await o.del(`/api/views/${mine.id}`)).status).toBe(404);
    expect((await viewer.del(`/api/views/${mine.id}`)).status).toBe(204);
  });

  it('ungültige Konfiguration wird abgelehnt', async () => {
    expect((await o.post(`/api/boards/${boardId}/views`, { name: 'Kaputt', config: { sort: 'chaos' } })).status).toBe(400);
  });
});
