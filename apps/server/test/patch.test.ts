import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/** PATCH ändert nur, was mitgeschickt wird – keine Vorgabewerte aus dem Anlege-Schema (zod 4 setzt sie sonst auch in partial()) */
dbDescribe('Teiländerungen und angeheftete Felder', () => {
  let o: ReturnType<typeof client>;
  let f: ReturnType<typeof client>;
  let fremdId: string;
  let boardId: string;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    o = client(app, owner.cookie);
    const fremd = await createUser('fremd@example.com');
    fremdId = fremd.id;
    f = client(app, fremd.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Teiländerungen' })).data.id;
    await o.post(`/api/boards/${boardId}/members`, { email: 'fremd@example.com', role: 'editor' });
  });

  it('Automation pausieren lässt Bedingungen stehen', async () => {
    const a = await o.post<{ id: string }>(`/api/boards/${boardId}/automations`, {
      name: 'Regel',
      trigger: { type: 'overdue' },
      conditions: [{ type: 'priorityAtLeast', value: 2 }],
      actions: [{ type: 'complete' }],
    });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    const r = await o.patch<{ enabled: boolean; conditions: unknown[] }>(`/api/automations/${a.data.id}`, { enabled: false });
    expect(r.status).toBe(200);
    expect(r.data.enabled).toBe(false);
    expect(r.data.conditions).toHaveLength(1);
  });

  it('Labelfarbe ändern behält den Namen', async () => {
    const l = await o.post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Wichtig', color: 'red' });
    const r = await o.patch<{ name: string; color: string }>(`/api/labels/${l.data.id}`, { color: 'blue' });
    expect(r.data).toMatchObject({ name: 'Wichtig', color: 'blue' });
  });

  it('Feld umbenennen behält Anzeige und Anheften; höchstens drei angeheftet', async () => {
    const mk = (name: string, pinned: boolean) =>
      o.post<{ id: string; pinned: boolean; status?: number }>(`/api/boards/${boardId}/fields`, { name, type: 'text', showOnCard: true, pinned });
    const a = await mk('A', true);
    expect(a.data.pinned).toBe(true);
    const renamed = await o.patch<{ name: string; pinned: boolean; showOnCard: boolean }>(`/api/fields/${a.data.id}`, { name: 'A2' });
    expect(renamed.data).toMatchObject({ name: 'A2', pinned: true, showOnCard: true });
    await mk('B', true);
    await mk('C', true);
    const d = await mk('D', true);
    expect(d.status).toBe(409);
    const e = await mk('E', false);
    expect((await o.patch(`/api/fields/${e.data.id}`, { pinned: true })).status).toBe(409);
    await o.patch(`/api/fields/${a.data.id}`, { pinned: false });
    expect((await o.patch(`/api/fields/${e.data.id}`, { pinned: true })).status).toBe(200);
  });

  it('Erwähnung verlinkt den Kommentar', async () => {
    const col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    const card = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Mit Kommentar' })).data;
    const cm = (await o.post<{ id: string }>(`/api/cards/${card.id}/comments`, { body: 'Hallo @Fremd', mentionIds: [fremdId] })).data;
    const n = (await f.get<{ notifications: { type: string; cardId: string; commentId: string | null }[] }>('/api/notifications')).data.notifications;
    expect(n.find((x) => x.type === 'mentioned' && x.cardId === card.id)?.commentId).toBe(cm.id);
  });
});
