import { beforeAll, expect, it } from 'vitest';
import type { Activity, Board, BoardParticipant, CardParticipation } from '@kaba/shared';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { board: Board; columns: { id: string }[]; cards: { id: string; title: string }[]; participants?: BoardParticipant[]; participations?: CardParticipation[]; members: { id: string }[] };

dbDescribe('0.90 Beteiligte ohne Konto (K3)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let editor: Awaited<ReturnType<typeof createUser>>;
  let viewer: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let other: string;
  const ids: Record<string, string> = {};
  const O = () => client(app, owner.cookie);
  const E = () => client(app, editor.cookie);
  const V = () => client(app, viewer.cookie);
  const snap = async (who = O(), id = boardId) => (await who.get<Snap>(`/api/boards/${id}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    editor = await createUser('edit@example.com', { name: 'Emil' });
    viewer = await createUser('view@example.com', { name: 'Vera' });
    boardId = (await O().post<{ id: string }>('/api/boards', { title: 'Umbau Ladenlokal' })).data.id;
    other = (await O().post<{ id: string }>('/api/boards', { title: 'Anderes Board' })).data.id;
    await O().post(`/api/boards/${boardId}/members`, { email: 'edit@example.com', role: 'editor' });
    await O().post(`/api/boards/${boardId}/members`, { email: 'view@example.com', role: 'viewer' });
    const col = (await snap()).columns[0]!.id;
    for (const [k, t] of [
      ['druck', 'Schaufensterfolie drucken'],
      ['schluessel', 'Schlüsselübergabe'],
    ] as const)
      ids[k] = (await O().post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: t })).data.id;
  });

  it('K-A01: ohne Aktivierung keine Daten und keine Schreibwege', async () => {
    const s = await snap();
    expect(s.board.participantsEnabled).toBe(false);
    expect(s.participants).toBeUndefined();
    expect(s.participations).toBeUndefined();
    expect((await E().post(`/api/boards/${boardId}/participants`, { name: 'Herr Krause' })).status).toBe(400);
    expect((await E().post(`/api/cards/${ids.druck}/participations`, { participantId: null, role: 'liefert' })).status).toBe(400);
  });

  it('Einschalten nur durch Besitzer*innen, Ereignis board.updated', async () => {
    expect((await E().put(`/api/boards/${boardId}/participants/enabled`, { enabled: true })).status).toBe(403);
    const r = await O().put<Board>(`/api/boards/${boardId}/participants/enabled`, { enabled: true });
    expect(r.status).toBe(200);
    expect(r.data.participantsEnabled).toBe(true);
    const s = await snap();
    expect(s.participants).toEqual([]);
    expect(s.participations).toEqual([]);
  });

  it('K-A05: dieselbe Person mit unterschiedlichen Rollen an zwei Karten, keine Einladung, kein Konto', async () => {
    const membersBefore = (await snap()).members.length;
    const p = await E().post<BoardParticipant>(`/api/boards/${boardId}/participants`, { name: 'Herr Krause', organization: 'Hausverwaltung' });
    expect(p.status, JSON.stringify(p.data)).toBe(201);
    // Keine Kontaktfelder
    expect((await E().post(`/api/boards/${boardId}/participants`, { name: 'X', email: 'x@example.com' })).status).toBe(400);
    // Gleicher Name wird nicht zusammengeführt
    const twin = (await E().post<BoardParticipant>(`/api/boards/${boardId}/participants`, { name: 'Herr Krause' })).data;
    expect(twin.id).not.toBe(p.data.id);
    const a = await E().post<CardParticipation>(`/api/cards/${ids.druck}/participations`, { participantId: p.data.id, role: 'liefert', contribution: 'Druckdaten bis Freitag' });
    expect(a.status, JSON.stringify(a.data)).toBe(201);
    const b = await E().post<CardParticipation>(`/api/cards/${ids.schluessel}/participations`, { participantId: p.data.id, role: 'Ansprechperson', contribution: 'Schlüsselübergabe am Montag' });
    expect(b.status).toBe(201);
    const s = await snap(V());
    expect(s.participants!.map((x) => x.name)).toEqual(['Herr Krause', 'Herr Krause']);
    expect(
      s
        .participations!.filter((x) => x.participantId === p.data.id)
        .map((x) => x.role)
        .sort(),
    ).toEqual(['Ansprechperson', 'liefert']);
    // Keine Mitgliedschaft, keine Einladung, kein Konto daraus
    expect(s.members.length).toBe(membersBefore);
    expect((await O().get<{ email: string }[]>(`/api/boards/${boardId}`)).status).toBe(200);
    expect(((await snap()) as unknown as { invitations: unknown[] }).invitations).toEqual([]);
    // Verlauf ohne Namen (Name wird live aufgelöst)
    const act = (await O().get<Activity[]>(`/api/cards/${ids.druck}/activity`)).data.find((x) => x.type === 'participation')!;
    expect(act.data).toMatchObject({ action: 'added', role: 'liefert', participantId: p.data.id });
    expect(JSON.stringify(act.data)).not.toContain('Krause');
  });

  it('Rechte: Lesende ändern nichts, Personen aus anderen Boards nicht zuordenbar', async () => {
    const s = await snap();
    const p = s.participants![0]!;
    expect((await V().post(`/api/boards/${boardId}/participants`, { name: 'Vera Extern' })).status).toBe(403);
    expect((await V().post(`/api/cards/${ids.druck}/participations`, { participantId: p.id, role: 'prüft' })).status).toBe(403);
    await O().put(`/api/boards/${other}/participants/enabled`, { enabled: true });
    const fremd = (await O().post<BoardParticipant>(`/api/boards/${other}/participants`, { name: 'Fremde Person' })).data;
    expect((await E().post(`/api/cards/${ids.druck}/participations`, { participantId: fremd.id, role: 'prüft' })).status).toBe(400);
    // Andere Boards legen ihre Personen nicht offen
    expect((await snap()).participants!.some((x) => x.name === 'Fremde Person')).toBe(false);
  });

  it('Versionsprüfung bei Person und Beteiligung; offener Rollenplatz wird zugeordnet', async () => {
    const s = await snap();
    const p = s.participants![0]!;
    expect((await E().patch(`/api/participants/${p.id}`, { name: 'Herr Krause', organization: 'HV Nord', expectedVersion: p.version + 1 })).status).toBe(409);
    const renamed = await E().patch<BoardParticipant>(`/api/participants/${p.id}`, { name: 'Herr Krause', organization: 'HV Nord', expectedVersion: p.version });
    expect(renamed.status).toBe(200);
    expect(renamed.data.version).toBe(p.version + 1);
    const slot = (await E().post<CardParticipation>(`/api/cards/${ids.druck}/participations`, { participantId: null, role: 'prüft', contribution: 'Korrekturabzug' })).data;
    expect(slot.participantId).toBeNull();
    expect((await E().patch(`/api/participations/${slot.id}`, { participantId: p.id, role: 'prüft', contribution: 'Korrekturabzug', expectedVersion: 5 })).status).toBe(409);
    const set = await E().patch<CardParticipation>(`/api/participations/${slot.id}`, { participantId: p.id, role: 'prüft', contribution: 'Korrekturabzug', expectedVersion: 0 });
    expect(set.status).toBe(200);
    expect(set.data).toMatchObject({ participantId: p.id, version: 1 });
  });

  it('Gast mit Zugang zum Board sieht die Beteiligten; ohne Board-Zugang nichts', async () => {
    const link = (await O().post<{ url: string }>(`/api/boards/${boardId}/share-links`, { name: 'Gäste', role: 'viewer', expiresInDays: null })).data;
    const token = new URL(link.url).pathname.split('/').pop()!;
    const res = await client(app).raw('POST', `/api/share/${token}/join`, { name: 'Gerda Gast' });
    expect(res.status).toBe(200);
    const g = client(app, cookieFrom(res));
    const gs = await g.get<Snap>(`/api/boards/${boardId}`);
    expect(gs.status).toBe(200);
    expect(gs.data.participants!.length).toBeGreaterThan(0);
    expect((await g.post(`/api/boards/${boardId}/participants`, { name: 'Gast trägt ein' })).status).toBe(403);
    expect([403, 404]).toContain((await g.get(`/api/boards/${other}`)).status);
  });

  it('Beteiligung entfernen lässt die Person bestehen; Person löschen zeigt Zuordnungen und entfernt sie bewusst', async () => {
    let s = await snap();
    const p = s.participants!.find((x) => x.organization === 'HV Nord')!;
    const one = s.participations!.find((x) => x.participantId === p.id && x.cardId === ids.schluessel)!;
    expect((await E().del(`/api/participations/${one.id}`)).status).toBe(204);
    s = await snap();
    expect(s.participants!.some((x) => x.id === p.id)).toBe(true);
    const usage = (await E().get<{ cardId: string; role: string }[]>(`/api/participants/${p.id}/usage`)).data;
    expect(usage.map((u) => u.role).sort()).toEqual(['liefert', 'prüft']);
    const blocked = await E().del<{ details?: { usage: unknown[] } }>(`/api/participants/${p.id}`);
    expect(blocked.status).toBe(409);
    expect((await E().del(`/api/participants/${p.id}?confirm=1`)).status).toBe(204);
    s = await snap();
    expect(s.participants!.some((x) => x.id === p.id)).toBe(false);
    expect(s.participations!.some((x) => x.participantId === p.id)).toBe(false);
  });

  it('K-A08: Vorlage/Kopie übernimmt nur offene Rollenplätze ohne Namen und Beitragstext', async () => {
    const s = await snap();
    const p = s.participants![0]!;
    await E().post(`/api/cards/${ids.schluessel}/participations`, { participantId: p.id, role: 'Ansprechperson', contribution: 'Herr Krause, Tel. 0123' });
    const file = (await O().get<{ template: { cards: { title: string; roles?: { role: string; contribution?: string }[] }[] } }>(`/api/boards/${boardId}/export`)).data;
    const text = JSON.stringify(file);
    expect(text).not.toContain('Krause');
    expect(text).not.toContain('0123');
    expect(file.template.cards.find((c) => c.title === 'Schlüsselübergabe')!.roles).toEqual([{ role: 'Ansprechperson' }]);
    const imp = await O().post<{ id: string }>('/api/import/kaba', { file: { format: 'kaba-board', version: 1, title: 'Kopie', template: file.template }, title: 'Kopie', withCards: true });
    expect(imp.status, JSON.stringify(imp.data)).toBe(201);
    const copy = await snap(O(), imp.data.id);
    expect(copy.board.participantsEnabled).toBe(true);
    expect(copy.participants).toEqual([]);
    const slot = copy.participations!.find((x) => x.cardId === copy.cards.find((c) => c.title === 'Schlüsselübergabe')!.id)!;
    expect(slot).toMatchObject({ participantId: null, role: 'Ansprechperson', contribution: null });
  });

  it('Ausschalten nur mit Bestätigung – dann ohne Reste', async () => {
    const r = await O().put(`/api/boards/${boardId}/participants/enabled`, { enabled: false });
    expect(r.status).toBe(409);
    expect((await O().put(`/api/boards/${boardId}/participants/enabled`, { enabled: false, confirm: true })).status).toBe(200);
    const s = await snap();
    expect(s.participants).toBeUndefined();
    await O().put(`/api/boards/${boardId}/participants/enabled`, { enabled: true });
    const again = await snap();
    expect(again.participants).toEqual([]);
    expect(again.participations).toEqual([]);
  });
});
