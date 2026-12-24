import { beforeAll, expect, it } from 'vitest';
import type { Activity, Board, BoardContext, BoardParticipant, CardDetail, CardParticipation, CardRelation } from '@kaba/shared';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Snap = {
  board: Board;
  columns: { id: string; title: string }[];
  fields: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string; assigneeIds: string[] }[];
  members: { id: string }[];
  invitations: unknown[];
  relations?: CardRelation[];
  participants?: BoardParticipant[];
  participations?: CardParticipation[];
};

/** 0.90 (K5): die drei Vorlagen-Piloten durchspielen – nicht nur anlegen */
dbDescribe('0.90 Vorlagen-Piloten (K5)', () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let b: ReturnType<typeof client>;
  let aId: string;
  let bId: string;
  let ownerCookie: string;
  let teamId: string;

  const board = async (templateId: string, withCards = true) => {
    const id = (await o.post<{ id: string }>('/api/boards', { title: templateId, templateId, withCards, teamId })).data.id;
    for (const e of ['k1@example.com', 'k2@example.com']) await o.post(`/api/boards/${id}/members`, { email: e, role: 'editor' });
    const s = (await o.get<Snap>(`/api/boards/${id}`)).data;
    const col = (t: string) => s.columns.find((x) => x.title === t)!.id;
    const field = (n: string) => s.fields.find((x) => x.name === n)!.id;
    const card = (t: string) => s.cards.find((x) => x.title === t)!;
    return { id, s, col, field, card };
  };
  const move = (c: ReturnType<typeof client>, id: string, columnId: string) =>
    c.post<{ details?: { gate?: { unmet: string[] } } }>(`/api/cards/${id}/move`, { columnId, beforeId: null, afterId: null });
  const detail = async (c: ReturnType<typeof client>, id: string) => (await c.get<CardDetail>(`/api/cards/${id}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const k1 = await createUser('k1@example.com', { name: 'Anna' });
    const k2 = await createUser('k2@example.com', { name: 'Bernd' });
    aId = k1.id;
    bId = k2.id;
    ownerCookie = owner.cookie;
    o = client(app, owner.cookie);
    a = client(app, k1.cookie);
    b = client(app, k2.cookie);
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Büro' })).data.id;
    for (const e of ['k1@example.com', 'k2@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
  });

  it('K-A01 Einfaches Kanban: kein Kontext, keine Beteiligten, keine Zusammenhänge, keine Hinweise – erste Karte ohne Zusatzschritt', async () => {
    const t = await board('builtin:simple', false);
    expect(t.s.board.participantsEnabled).toBe(false);
    expect(t.s.participants).toBeUndefined();
    expect(t.s.relations).toEqual([]);
    const ctx = (await o.get<BoardContext>(`/api/boards/${t.id}/context`)).data;
    expect(ctx).toMatchObject({ description: null, outcome: null, refs: [] });
    const c = await o.post<{ id: string }>(`/api/boards/${t.id}/cards`, { columnId: t.col('Offen'), title: 'Erste Aufgabe' });
    expect(c.status).toBe(201);
    expect((await detail(o, c.data.id)).hints).toBeUndefined();
  });

  it('Kleiner Kundenauftrag: Platzhalter auf neue IDs, offene Rollen ohne Personen, Übergabe an zweite Person, Externe nur als Beteiligte', async () => {
    const t = await board('builtin:clients');
    expect(t.s.board.sourceTemplate).toEqual({ id: 'builtin:clients', version: 4 });
    const briefing = t.card('Sonnenkorn – Briefing Herbstflyer');
    const prep = t.card('Sonnenkorn – Texte und Fotos vorbereiten');
    const design = t.card('Sonnenkorn – Flyer gestalten');
    const handover = t.card('Sonnenkorn – Druckdaten übergeben');
    // Zusammenhänge zeigen auf die neuen Karten dieses Boards
    const rel = (from: string, to: string) => t.s.relations!.find((r) => r.fromId === from && r.toId === to);
    expect(rel(briefing.id, prep.id)?.kind).toBe('basis');
    expect(rel(prep.id, design.id)?.kind).toBe('delivers');
    expect(rel(design.id, handover.id)?.kind).toBe('delivers');
    // Kontext: Ziel und maßgebliches Briefing (Karte dieses Boards)
    const ctx = (await b.get<BoardContext>(`/api/boards/${t.id}/context`)).data;
    expect(ctx.outcome).toBeTruthy();
    expect(ctx.description).toContain('Rechnungsfreigabe');
    expect(ctx.refs).toEqual([expect.objectContaining({ kind: 'card', cardId: briefing.id, title: briefing.title })]);
    // Offene Rollenplätze ohne reale Personen; keine zusätzlichen Mitglieder oder Einladungen
    expect(t.s.board.participantsEnabled).toBe(true);
    expect(t.s.participants).toEqual([]);
    expect(t.s.participations!.map((p) => p.participantId)).toEqual([null, null, null]);
    expect(t.s.members).toHaveLength(3);
    expect(t.s.invitations).toEqual([]);
    // Übergabe: Anna beginnt die Umsetzung und ist damit zuständig; Bernd übernimmt danach
    const card = (await o.post<{ id: string }>(`/api/boards/${t.id}/cards`, { columnId: t.col('Briefing'), title: 'Musikschule – Flyer' })).data;
    expect((await move(a, card.id, t.col('In Umsetzung'))).status).toBe(200);
    expect((await detail(o, card.id)).assigneeIds).toEqual([aId]);
    expect((await a.put(`/api/cards/${card.id}/assignees`, { ids: [bId] })).status).toBe(200);
    expect((await detail(b, card.id)).assigneeIds).toEqual([bId]);
    // Externe Ansprechperson nur als Beteiligte – kein Konto, keine Einladung
    const person = (await a.post<BoardParticipant>(`/api/boards/${t.id}/participants`, { name: 'Frau Korn', organization: 'Bäckerei Sonnenkorn' })).data;
    const slot = t.s.participations!.find((p) => p.cardId === briefing.id)!;
    expect((await a.patch(`/api/participations/${slot.id}`, { participantId: person.id, role: slot.role, contribution: slot.contribution, expectedVersion: slot.version })).status).toBe(200);
    const after = (await o.get<Snap>(`/api/boards/${t.id}`)).data;
    expect(after.members).toHaveLength(3);
    expect(after.invitations).toEqual([]);
    // Fehlende interne Freigabe: Hinweis führt zum Feld, der Wechsel scheitert mit demselben Grund
    const proj = t.card('Musikschule – Plakat');
    // K-R02: Ziel ausdrücklich gewählt („Rechnung“), nicht aus der Spaltenreihenfolge geraten
    const hints = (await a.get<{ hints: NonNullable<CardDetail['hints']> }>(`/api/cards/${proj.id}/hints?to=${t.col('Rechnung')}`)).data.hints;
    expect(hints[0]).toMatchObject({ kind: 'entryGate', columnTitle: 'Rechnung' });
    expect(hints[0]!.items[0]!.target).toEqual({ kind: 'field', fieldId: t.field('Rechnungsfreigabe') });
    const mv = await move(a, proj.id, t.col('Rechnung'));
    expect(mv.status).toBe(422);
    expect(mv.data.details!.gate!.unmet).toEqual(hints[0]!.items.map((i) => i.text));
  });

  it('Geregelter Rechnungseingang: Hinweis führt zum fehlenden Feld; Freigabeverfall durch neue Datei bleibt nachvollziehbar', async () => {
    const t = await board('builtin:invoices', false);
    expect(t.s.board.sourceTemplate).toEqual({ id: 'builtin:invoices', version: 4 });
    expect(t.s.board.participantsEnabled).toBe(false);
    const ctx = (await o.get<BoardContext>(`/api/boards/${t.id}/context`)).data;
    expect(ctx.description).toContain('Vier-Augen');
    const c = (await o.post<{ id: string }>(`/api/boards/${t.id}/cards`, { columnId: t.col('Sachlich prüfen'), title: 'Druckerei Nord' })).data;
    await o.put(`/api/cards/${c.id}/fields`, { fieldId: t.field('Betrag'), value: 240 });
    // Ohne „Sachlich richtig“ nicht in die Freigabe – Hinweis zeigt genau das Feld
    const h = (await o.get<{ hints: NonNullable<CardDetail['hints']> }>(`/api/cards/${c.id}/hints?to=${t.col('Freigabe')}`)).data.hints;
    expect(h[0]).toMatchObject({ columnTitle: 'Freigabe' });
    expect(h[0]!.items[0]!.target).toEqual({ kind: 'field', fieldId: t.field('Sachlich richtig') });
    const mv = await move(o, c.id, t.col('Freigabe'));
    expect(mv.status).toBe(422);
    expect(mv.data.details!.gate!.unmet).toEqual(h[0]!.items.map((i) => i.text));
    // Abhaken → Regel schiebt in die Freigabe; Anna gibt frei → zur Zahlung
    await o.put(`/api/cards/${c.id}/fields`, { fieldId: t.field('Sachlich richtig'), value: true });
    expect((await a.post(`/api/cards/${c.id}/approval`, { fieldId: t.field('Freigabe'), decision: 'approve' })).status).toBe(200);
    expect((await detail(o, c.id)).columnId).toBe(t.col('Zur Zahlung'));
    // Neue Rechnungsdatei → Freigabe verfällt, Verlauf nennt den Grund
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(Buffer.from('%PDF-1.4 korrigiert'))], 'Rechnung-korrigiert.pdf', { type: 'application/pdf' }));
    const up = await app.request(`/api/cards/${c.id}/attachments`, { method: 'POST', body: fd, headers: { cookie: ownerCookie, origin: 'http://localhost:3999' } });
    expect(up.status, await up.clone().text()).toBeLessThan(300);
    const act = (await o.get<Activity[]>(`/api/cards/${c.id}/activity`)).data;
    const expired = act.find((x) => x.type === 'field' && x.data.decision === 'expired');
    expect(expired?.data.reason).toBeTruthy();
    const f = (await detail(o, c.id)).custom[t.field('Freigabe')] as { status?: string } | null;
    expect(f?.status ?? null).not.toBe('approved');
  });

  it('Gastzugang beendet: Kontext, Zusammenhänge und Beteiligte sind nicht mehr erreichbar', async () => {
    const t = await board('builtin:clients');
    const link = (await o.post<{ id: string; url: string }>(`/api/boards/${t.id}/share-links`, { name: 'Kunde', role: 'viewer', expiresInDays: null })).data;
    const token = new URL(link.url).pathname.split('/').pop()!;
    const res = await client(app).raw('POST', `/api/share/${token}/join`, { name: 'Gerda Gast' });
    const g = client(app, cookieFrom(res));
    const s = await g.get<Snap>(`/api/boards/${t.id}`);
    expect(s.status).toBe(200);
    expect(s.data.relations!.length).toBe(3);
    expect(s.data.participations!.length).toBe(3);
    const links = (await o.get<{ id: string }[]>(`/api/boards/${t.id}/share-links`)).data;
    expect((await o.del(`/api/share-links/${links[0]!.id}`)).status).toBe(204);
    for (const p of [`/api/boards/${t.id}`, `/api/boards/${t.id}/context`]) expect([401, 403, 404]).toContain((await g.get(p)).status);
    const slot = s.data.participations![0]!;
    expect([401, 403, 404]).toContain((await g.patch(`/api/participations/${slot.id}`, { participantId: null, role: 'x', expectedVersion: slot.version })).status);
  });
});
