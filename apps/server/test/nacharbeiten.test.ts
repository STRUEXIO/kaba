import { afterAll, beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/* Prüfbericht v0.27, Paket 0: F01 Zustellung nach Zugangsentzug, F02 nur gewählte Freigabe, F03 Einladungen gezielt annehmen */

type Link = { id: string; url: string };

dbDescribe('Nacharbeiten F01–F03', () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let member: Awaited<ReturnType<typeof createUser>>;
  let schemaMod: typeof import('../src/db/index.js');
  let mailMod: typeof import('../src/mail.js');
  let deliverMod: typeof import('../src/deliver.js');
  const sent: { to: string; subject: string; text: string }[] = [];
  let failSmtp = false;

  const board = async (title: string) => {
    const id = (await o.post<{ id: string }>('/api/boards', { title })).data.id;
    const col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${id}`)).data.columns[0]!.id;
    return { id, col };
  };
  const assign = async (b: { id: string; col: string }, title: string) => {
    const card = (await o.post<{ id: string }>(`/api/boards/${b.id}/cards`, { columnId: b.col, title })).data;
    await o.put(`/api/cards/${card.id}/assignees`, { ids: [member.id] });
    return card.id;
  };
  const role = async (boardId: string, userId: string) => {
    const { db, schema } = schemaMod;
    const [r] = await db
      .select({ role: schema.boardAccess.role })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.userId, userId)));
    return r?.role ?? null;
  };
  const outbox = async () => {
    const { db, schema } = schemaMod;
    return (await db.select().from(schema.mailOutbox)).filter((x) => x.to === 'mitglied@example.com');
  };
  const reset = async () => {
    const { db, schema } = schemaMod;
    await db.delete(schema.mailOutbox);
    await db.update(schema.notification).set({ emailedAt: new Date(), pushedAt: new Date() });
    sent.length = 0;
  };
  /** Wartende Mails sofort fällig machen und die Warteschlange abarbeiten */
  const runOutbox = async () => {
    const { db, schema } = schemaMod;
    await db.update(schema.mailOutbox).set({ nextAttemptAt: new Date(Date.now() - 1000) });
    await mailMod.processOutbox();
  };
  const prefs = (p: object = {}) =>
    m.put('/api/me/notify-prefs', {
      email: { mentioned: true, assigned: true, comment: true, due: true, invited: true, reminder: true, handover: true },
      push: { mentioned: true, assigned: true, comment: true, due: true, invited: true, reminder: true, handover: true },
      emailMode: 'instant',
      quiet: { enabled: false, from: '20:00', to: '07:00', weekend: false },
      timeZone: 'Europe/Berlin',
      ...p,
    });

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    schemaMod = await import('../src/db/index.js');
    mailMod = await import('../src/mail.js');
    deliverMod = await import('../src/deliver.js');
    owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    member = await createUser('mitglied@example.com', { name: 'Max' });
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    const { setSetting } = await import('../src/settings.js');
    await setSetting(
      'smtp',
      { enabled: true, host: 'smtp.test', port: 587, security: 'starttls', username: '', passwordEnc: null, fromEmail: 'kaba@test', fromName: 'KaBa', replyTo: '', allowSelfSigned: false },
      null,
    );
    mailMod.setMailSender(async (_t, mail) => {
      if (failSmtp) throw Object.assign(new Error('Verbindung abgelehnt'), { code: 'ECONNREFUSED' });
      sent.push({ to: String(mail.to), subject: String(mail.subject), text: String(mail.text) });
    });
    await prefs();
  });
  afterAll(() => mailMod.setMailSender(null));

  it('F01: Mail in der Warteschlange, Zugang entzogen, SMTP wieder da → keine Zustellung', async () => {
    const b = await board('Geheimprojekt');
    await o.post(`/api/boards/${b.id}/members`, { email: 'mitglied@example.com', role: 'editor' });
    await reset();
    await assign(b, 'Vertrauliche Karte');
    failSmtp = true;
    await deliverMod.dispatchEmails(new Date(Date.now() + 5 * 60_000));
    const [queued] = await outbox();
    expect(queued?.userId).toBe(member.id);
    expect(queued?.notificationIds?.length).toBe(1);
    // SMTP gestört: Mail bleibt mit Fehler in der Warteschlange
    await runOutbox();
    expect((await outbox())[0]!.status).toBe('pending');
    // Zugang entziehen, SMTP wieder freigeben
    await o.del(`/api/boards/${b.id}/members/${member.id}`);
    failSmtp = false;
    await runOutbox();
    const [after] = await outbox();
    expect(after!.status).toBe('cancelled');
    expect(sent).toEqual([]);
  });

  it('F01: Sammelmail wird aus den noch gültigen Meldungen neu gebaut', async () => {
    const b1 = await board('Board Eins');
    const b2 = await board('Board Zwei');
    for (const b of [b1, b2]) await o.post(`/api/boards/${b.id}/members`, { email: 'mitglied@example.com', role: 'editor' });
    await prefs({ emailMode: 'bundle' });
    await reset();
    await assign(b1, 'Geheimer Titel');
    await assign(b2, 'Offener Titel');
    failSmtp = true; // dispatchEmails stößt den Versand sofort an – erst nach dem Entzug zustellen
    await deliverMod.dispatchEmails(new Date(Date.now() + 20 * 60_000));
    expect((await outbox())[0]!.notificationIds).toHaveLength(2);
    await o.del(`/api/boards/${b1.id}/members/${member.id}`);
    failSmtp = false;
    await runOutbox();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Offener Titel');
    expect(sent[0]!.text).not.toContain('Geheimer Titel');
    await prefs();
  });

  it('F01: Ruhezeit beim Versandversuch verschiebt, abgewählte E-Mail verwirft', async () => {
    const b = await board('Ruhig');
    await o.post(`/api/boards/${b.id}/members`, { email: 'mitglied@example.com', role: 'editor' });
    await reset();
    await assign(b, 'Später');
    failSmtp = true;
    await deliverMod.dispatchEmails(new Date(Date.now() + 5 * 60_000));
    const [q] = await outbox();
    failSmtp = false;
    await prefs({ quiet: { enabled: true, from: '00:00', to: '23:59', weekend: false } });
    const later = await deliverMod.revalidateNotificationMail(member.id, q!.notificationIds!);
    expect(later.action).toBe('later');
    await prefs({ email: { mentioned: true, assigned: false, comment: true, due: true, invited: true, reminder: true, handover: true } });
    const drop = await deliverMod.revalidateNotificationMail(member.id, q!.notificationIds!);
    expect(drop.action).toBe('drop');
    await prefs();
  });

  it('F01: aufgeschobene Pushes – Sammel-Push nur aus noch berechtigten Meldungen', async () => {
    const { db, schema } = schemaMod;
    const b1 = await board('Push Eins');
    const b2 = await board('Push Zwei');
    for (const b of [b1, b2]) await o.post(`/api/boards/${b.id}/members`, { email: 'mitglied@example.com', role: 'editor' });
    const c1 = (await o.post<{ id: string }>(`/api/boards/${b1.id}/cards`, { columnId: b1.col, title: 'Eins' })).data.id;
    const c2 = (await o.post<{ id: string }>(`/api/boards/${b2.id}/cards`, { columnId: b2.col, title: 'Zwei' })).data.id;
    const past = new Date(Date.now() - 60_000);
    const rows = await db
      .insert(schema.notification)
      .values([
        { userId: member.id, type: 'reminder', boardId: b1.id, cardId: c1, text: 'a', pushAfter: past, emailedAt: new Date() },
        { userId: member.id, type: 'reminder', boardId: b2.id, cardId: c2, text: 'b', pushAfter: past, emailedAt: new Date() },
      ])
      .returning({ id: schema.notification.id });
    // Zugriff auf Board 1 endet über eine nicht bereinigte Quelle: direkt in der Tabelle (simuliert Linkablauf)
    await db.delete(schema.boardGrant).where(and(eq(schema.boardGrant.boardId, b1.id), eq(schema.boardGrant.userId, member.id)));
    const byUser = await deliverMod.deferredPushRows(rows.map((r) => r.id));
    expect(byUser.get(member.id)?.map((r) => r.cardTitle)).toEqual(['Zwei']);
    // Push abgewählt → gar nichts
    await prefs({ push: { mentioned: true, assigned: true, comment: true, due: true, invited: true, reminder: false, handover: true } });
    expect((await deliverMod.deferredPushRows(rows.map((r) => r.id))).size).toBe(0);
    await prefs();
  });

  it('F02: Direkte Freigabe entfernen lässt den Linkbeitritt bestehen', async () => {
    const b = await board('Mit Link');
    const l = (await o.post<Link>(`/api/boards/${b.id}/share-links`, { name: 'Partner', role: 'commenter', expiresInDays: null })).data;
    const token = new URL(l.url).pathname.split('/').pop()!;
    expect((await client(app, member.cookie).raw('POST', `/api/share/${token}/join`, { name: '' })).status).toBe(200);
    await o.post(`/api/boards/${b.id}/members`, { email: 'mitglied@example.com', role: 'editor' });
    expect(await role(b.id, member.id)).toBe('editor');
    const r = await o.del<{ remaining: { source: string }[] }>(`/api/boards/${b.id}/members/${member.id}?quelle=direkt`);
    expect(r.data.remaining.map((s) => s.source)).toEqual(['link']);
    expect(await role(b.id, member.id)).toBe('commenter');
    // Board verlassen beendet alle persönlichen Zugänge
    await m.del(`/api/boards/${b.id}/members/${member.id}`);
    expect(await role(b.id, member.id)).toBe(null);
  });

  it('F03: Nur die angenommene Teameinladung wird wirksam', async () => {
    const tA = (await o.post<{ id: string }>('/api/teams', { name: 'Team A' })).data.id;
    const tB = (await o.post<{ id: string }>('/api/teams', { name: 'Team B' })).data.id;
    const gA = (await o.post<{ id: string }>(`/api/teams/${tA}/groups`, { name: 'Gruppe A' })).data.id;
    const gB = (await o.post<{ id: string }>(`/api/teams/${tB}/groups`, { name: 'Gruppe B' })).data.id;
    const ia = await o.post<{ status: string; inviteUrl: string }>(`/api/teams/${tA}/invitations`, { email: 'neu@example.com', groupIds: [gA] });
    await o.post(`/api/teams/${tB}/invitations`, { email: 'neu@example.com', groupIds: [gB] });
    const token = new URL(ia.data.inviteUrl).searchParams.get('token')!;
    // Einladungsseite nennt die vorgesehenen Gruppen
    expect((await client(app).get<{ groups: string[] }>(`/api/team-invitations/${token}`)).data.groups).toEqual(['Gruppe A']);
    // Konto über den Link anlegen und genau diese Einladung annehmen
    const reg = await client(app).raw('POST', `/api/team-invitations/${token}/register`, { name: 'Neu', password: 'geheim1234' });
    expect(reg.status).toBe(200);
    const { cookieFrom } = await import('./helpers');
    const n = client(app, cookieFrom(reg));
    expect((await n.get<{ id: string }[]>('/api/teams')).data).toEqual([]);
    expect((await n.post(`/api/team-invitations/${token}/accept`)).status).toBe(200);
    const teams = (await n.get<{ id: string }[]>('/api/teams')).data.map((t) => t.id);
    expect(teams).toEqual([tA]);
    // Einladung B ist noch offen und in der App sichtbar
    const mine = (await n.get<{ id: string; teamId: string; groups: string[] }[]>('/api/me/team-invitations')).data;
    expect(mine.map((i) => [i.teamId, i.groups])).toEqual([[tB, ['Gruppe B']]]);
    expect((await o.get<{ invitations: { email: string }[] }>(`/api/teams/${tB}`)).data.invitations.map((i) => i.email)).toEqual(['neu@example.com']);
    // Ablehnen entfernt nur diese Einladung
    expect((await n.post(`/api/me/team-invitations/${mine[0]!.id}/decline`)).status).toBe(200);
    expect((await o.get<{ invitations: unknown[] }>(`/api/teams/${tB}`)).data.invitations).toEqual([]);
  });

  it('F03: Bestehendes Konto – Einladung erzeugt noch keine Mitgliedschaft; „Direkt aufnehmen“ ist eigene Aktion', async () => {
    const t = (await o.post<{ id: string }>('/api/teams', { name: 'Team C' })).data.id;
    const g = (await o.post<{ id: string }>(`/api/teams/${t}/groups`, { name: 'Gestaltung' })).data.id;
    const r = await o.post<{ status: string }>(`/api/teams/${t}/invitations`, { email: 'mitglied@example.com', groupIds: [g] });
    expect(r.data.status).toBe('invited');
    expect((await m.get<{ id: string }[]>('/api/teams')).data.map((x) => x.id)).not.toContain(t);
    const inv = (await m.get<{ id: string; teamId: string }[]>('/api/me/team-invitations')).data.find((i) => i.teamId === t)!;
    expect((await m.post(`/api/me/team-invitations/${inv.id}/accept`)).status).toBe(200);
    const detail = (await o.get<{ members: { id: string; groupIds: string[] }[] }>(`/api/teams/${t}`)).data;
    expect(detail.members.find((x) => x.id === member.id)?.groupIds).toEqual([g]);
    // Direkt aufnehmen nur für bestehende, bestätigte Konten
    const t2 = (await o.post<{ id: string }>('/api/teams', { name: 'Team D' })).data.id;
    expect((await o.post(`/api/teams/${t2}/invitations`, { email: 'gibtsnicht@example.com', direct: true })).status).toBe(400);
    expect((await o.post<{ status: string }>(`/api/teams/${t2}/invitations`, { email: 'mitglied@example.com', direct: true })).data.status).toBe('added');
  });
});
