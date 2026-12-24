import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Zustellung: E-Mail gebündelt, Ruhezeiten, Push', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let member: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let columnId: string;
  let fake: Server;
  let received: { status: number; auth?: string; bytes: number }[] = [];
  let reply = 201;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    member = await createUser('mitglied@example.com');
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Z' })).data.id;
    columnId = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    await o.post(`/api/boards/${boardId}/members`, { email: 'mitglied@example.com', role: 'editor' });
    // Fake-Push-Dienst
    fake = createServer((req, res) => {
      let n = 0;
      req.on('data', (c: Buffer) => (n += c.length));
      req.on('end', () => {
        received.push({ status: reply, auth: req.headers.authorization, bytes: n });
        res.writeHead(reply).end();
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    // Echte Verschlüsselung + VAPID, Versand per http an den Fake-Dienst
    const webpush = (await import('web-push')).default;
    const { setPushSender } = await import('../src/deliver.js');
    setPushSender(async (sub, payload, options) => {
      const d = webpush.generateRequestDetails(sub, payload, options);
      const res = await fetch(d.endpoint, { method: d.method, headers: d.headers as Record<string, string>, body: d.body as Buffer });
      if (res.status >= 400) throw Object.assign(new Error('push'), { statusCode: res.status });
    });
    await markAllEmailed();
  });
  afterAll(() => fake?.close());

  const setPrefs = (p: object) =>
    m.put('/api/me/notify-prefs', {
      email: { mentioned: true, assigned: true, comment: false, due: true, invited: true },
      push: { mentioned: true, assigned: true, comment: true, due: true, invited: true },
      emailMode: 'bundle',
      quiet: { enabled: false, from: '20:00', to: '07:00', weekend: false },
      timeZone: 'Europe/Berlin',
      ...p,
    });
  const assign = async (title: string) => {
    const card = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId, title })).data;
    await o.put(`/api/cards/${card.id}/assignees`, { ids: [member.id] });
    return card;
  };
  const outbox = async () => {
    const { db, schema } = await import('../src/db/index.js');
    return (await db.select().from(schema.mailOutbox)).filter((x) => x.to === 'mitglied@example.com');
  };
  const clearOutbox = async () => {
    const { db, schema } = await import('../src/db/index.js');
    await db.delete(schema.mailOutbox);
  };
  const markAllEmailed = async () => {
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.notification).set({ emailedAt: new Date() });
  };

  it('Gebündelt: erst nach 15 Minuten, dann eine Sammel-Mail', async () => {
    const { dispatchEmails } = await import('../src/deliver.js');
    await setPrefs({});
    await assign('Eins');
    await assign('Zwei');
    await dispatchEmails(new Date(Date.now() + 5 * 60_000));
    expect(await outbox()).toHaveLength(0);
    await dispatchEmails(new Date(Date.now() + 16 * 60_000));
    const mails = await outbox();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe('2 neue Benachrichtigungen');
    expect(mails[0]!.text).toContain('„Eins“');
    expect(mails[0]!.text).toContain('„Zwei“');
    // nicht doppelt
    await dispatchEmails(new Date(Date.now() + 30 * 60_000));
    expect(await outbox()).toHaveLength(1);
    await clearOutbox();
  });

  it('In der App gelesen = keine E-Mail', async () => {
    const { dispatchEmails } = await import('../src/deliver.js');
    await setPrefs({ emailMode: 'instant' });
    await assign('Gelesen');
    await m.post('/api/notifications/read', {});
    await dispatchEmails(new Date(Date.now() + 5 * 60_000));
    expect(await outbox()).toHaveLength(0);
  });

  it('Ruhezeiten halten E-Mails zurück, danach kommen sie', async () => {
    const { dispatchEmails } = await import('../src/deliver.js');
    await setPrefs({ emailMode: 'instant', quiet: { enabled: true, from: '20:00', to: '07:00', weekend: false } });
    await assign('Nachts');
    const night = new Date('2030-01-15T22:30:00+01:00'); // Berlin 22:30
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    await db.update(schema.notification).set({ createdAt: new Date(night.getTime() - 10 * 60_000) }).where(eq(schema.notification.userId, member.id));
    await dispatchEmails(night);
    expect(await outbox()).toHaveLength(0);
    await dispatchEmails(new Date('2030-01-16T07:05:00+01:00'));
    expect((await outbox()).map((x) => x.subject)).toEqual([expect.stringContaining('„Nachts“')]);
    await clearOutbox();
    await markAllEmailed();
  });

  it('Push: verschlüsselt an das Gerät, nicht in Ruhezeiten, abgelaufene Abos fliegen raus', async () => {
    const { pushNotification } = await import('../src/deliver.js');
    const { db, schema } = await import('../src/db/index.js');
    const { desc, eq } = await import('drizzle-orm');
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const port = (fake.address() as { port: number }).port;
    const sub = {
      endpoint: `http://127.0.0.1:${port}/push/abc`,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    };
    expect((await m.post('/api/push/subscriptions', sub)).status).toBe(201);
    const key = (await m.get<{ publicKey: string }>('/api/push/key')).data.publicKey;
    expect(key.length).toBeGreaterThan(40);

    const latest = async () =>
      (await db.select({ id: schema.notification.id }).from(schema.notification).where(eq(schema.notification.userId, member.id)).orderBy(desc(schema.notification.id)).limit(1))[0]!.id;

    await setPrefs({});
    received = [];
    await assign('Push mich');
    await pushNotification(await latest());
    expect(received).toHaveLength(1);
    expect(received[0]!.auth).toMatch(/^vapid t=/);
    expect(received[0]!.bytes).toBeGreaterThan(50); // verschlüsselte Nutzlast
    // zweiter Aufruf (z. B. zweite Instanz) sendet nicht erneut
    await pushNotification(await latest());
    expect(received).toHaveLength(1);

    // Ruhezeit rund um die Uhr → kein Push
    await setPrefs({ quiet: { enabled: true, from: '00:00', to: '23:59', weekend: true } });
    await assign('Leise');
    await pushNotification(await latest());
    expect(received).toHaveLength(1);

    // Abo abgelaufen (410) → wird gelöscht
    await setPrefs({});
    reply = 410;
    await assign('Weg');
    await pushNotification(await latest());
    expect(await db.select().from(schema.pushSubscription)).toHaveLength(0);
    reply = 201;
  });

  it('Neue Frist ersetzt die alte Fristerinnerung', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { and, eq } = await import('drizzle-orm');
    const card = await assign('Frist');
    const { notify } = await import('../src/collab.js');
    await db.transaction((tx) => notify(tx, { userIds: [member.id], type: 'due', boardId, cardId: card.id, actorId: null }));
    const count = async () =>
      (await db.select().from(schema.notification).where(and(eq(schema.notification.cardId, card.id), eq(schema.notification.type, 'due')))).length;
    expect(await count()).toBe(1);
    const v = (await o.get<{ version: number }>(`/api/cards/${card.id}`)).data.version;
    await o.patch(`/api/cards/${card.id}`, { dueAt: '2031-05-05T00:00:00.000Z', dueHasTime: false, expectedVersion: v });
    expect(await count()).toBe(0);
  });
});
