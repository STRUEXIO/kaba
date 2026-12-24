import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { columns: { id: string; title: string }[]; cards: { id: string; title: string; version: number }[] };

describe('SSRF-Liste', async () => {
  const { isPrivateAddress, eventGroup, backoffMs } = await import('../src/webhooks.js');
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.20.0.5', true],
    ['192.168.178.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['::1', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['::ffff:127.0.0.1', true],
    ['0.0.0.0', true],
    ['8.8.8.8', false],
    ['2a00:1450:4001::200e', false],
    ['::ffff:8.8.8.8', false],
  ])('%s → intern %s', (ip, priv) => expect(isPrivateAddress(ip)).toBe(priv));
  it('Gruppen', () => {
    expect(eventGroup('card.upserted')).toBe('card');
    expect(eventGroup('label.deleted')).toBe('board');
    expect(eventGroup('view.upserted')).toBeNull();
    expect(eventGroup('automations.changed')).toBeNull();
  });
  it('Senden prüft die tatsächlich aufgelöste Adresse', async () => {
    const { sendWebhook } = await import('../src/webhooks.js');
    const r = await sendWebhook('http://localhost:9/x', 'geheim', 'ping', '{}', false);
    expect(r.status).toBeNull();
    expect(r.error).toContain('internen Netz');
    const direct = await sendWebhook('http://127.0.0.1:9/x', 'geheim', 'ping', '{}', false);
    expect(direct.error).toContain('internen Netz');
    // Erlaubt: Verbindung wird versucht (Port 9 ist zu → Verbindungsfehler statt Sperre)
    const allowed = await sendWebhook('http://127.0.0.1:9/x', 'geheim', 'ping', '{}', true);
    expect(allowed.error).not.toContain('internen Netz');
  });
  it('echter HTTP-Versand (intern erlaubt)', async () => {
    const http = await import('node:http');
    const { sendWebhook, signature } = await import('../src/webhooks.js');
    let got: { headers: Record<string, unknown>; body: string } | null = null;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got = { headers: req.headers, body };
        res.statusCode = 204;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const r = await sendWebhook(`http://localhost:${port}/hook`, 'geheim', 'card.upserted', '{"a":1}', true);
    server.close();
    expect(r).toMatchObject({ status: 204, error: null });
    expect(got!.body).toBe('{"a":1}');
    expect(got!.headers['x-kaba-signature']).toBe(signature('geheim', String(got!.headers['x-kaba-timestamp']), '{"a":1}'));
  });
  it('Wartezeit wächst bis 6 h', () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(30)).toBe(6 * 3600_000);
  });
});

dbDescribe('Kalender, API-Tokens, Webhooks', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let member: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let o: ReturnType<typeof client>;
  let snap: Snap;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const bearer = (token: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Owner' });
    member = await createUser('member@example.com', { name: 'Mitglied' });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Akademie' })).data.id;
    await o.post(`/api/boards/${boardId}/members`, { email: 'member@example.com', role: 'editor' });
    await refresh();
  });

  /* ---------- iCal ---------- */

  it('iCal: „Meine Fristen“ enthält nur zugewiesene Karten mit Frist', async () => {
    const col = snap.columns[0]!.id;
    const mine = (await o.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Bericht; final' })).data;
    const other = (await o.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Nicht meins' })).data;
    await o.patch(`/api/cards/${mine.id}`, { dueAt: '2026-10-24T00:00:00.000Z', dueHasTime: false, expectedVersion: mine.version });
    await o.patch(`/api/cards/${other.id}`, { dueAt: '2026-10-25T00:00:00.000Z', dueHasTime: false, expectedVersion: other.version });
    await o.put(`/api/cards/${mine.id}/assignees`, { ids: [owner.id] });

    const feed = await o.post<{ url: string; webcalUrl: string; id: string }>('/api/me/feeds', { boardId: null });
    expect(feed.status).toBe(201);
    expect(feed.data.webcalUrl).toMatch(/^webcal:/);
    const path = new URL(feed.data.url).pathname;
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/calendar');
    const ics = await res.text();
    expect(ics).toContain('SUMMARY:Bericht\\; final');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261024');
    expect(ics).not.toContain('Nicht meins');

    // Board-Feed enthält alle Karten mit Frist
    const bf = await o.post<{ url: string }>('/api/me/feeds', { boardId });
    const bics = await (await app.request(new URL(bf.data.url).pathname)).text();
    expect(bics).toContain('Nicht meins');
    expect(bics).toContain('X-WR-CALNAME:KaBa – Akademie');

    // Neu erzeugen macht den alten Link ungültig
    const again = await o.post<{ url: string }>('/api/me/feeds', { boardId: null });
    expect((await app.request(path)).status).toBe(404);
    expect((await app.request(new URL(again.data.url).pathname)).status).toBe(200);
    const list = await o.get<{ boardId: string | null }[]>('/api/me/feeds');
    expect(list.data).toHaveLength(2);
    expect(JSON.stringify(list.data)).not.toContain('kcal_');
  });

  it('iCal: Nach Entfernen aus dem Board liefert der Board-Feed nichts mehr', async () => {
    const m = client(app, member.cookie);
    const f = await m.post<{ url: string }>('/api/me/feeds', { boardId });
    const p = new URL(f.data.url).pathname;
    expect((await app.request(p)).status).toBe(200);
    await o.del(`/api/boards/${boardId}/members/${member.id}`);
    expect((await app.request(p)).status).toBe(404);
    await o.post(`/api/boards/${boardId}/members`, { email: 'member@example.com', role: 'editor' });
  });

  it('iCal: Unsinn und fremde Boards', async () => {
    expect((await app.request('/api/ical/kcal_gibtesnichtgibtesnicht12345.ics')).status).toBe(404);
    expect((await app.request('/api/ical/x')).status).toBe(404);
    const stranger = await createUser('fremd@example.com');
    expect((await client(app, stranger.cookie).post('/api/me/feeds', { boardId })).status).toBe(404);
  });

  /* ---------- API-Tokens ---------- */

  it('API-Token: lesen, schreiben, Grenzen', async () => {
    const r = await o.post<{ token: string; info: { prefix: string; scope: string } }>('/api/me/tokens', { name: 'Skript', scope: 'read', expiresInDays: null });
    expect(r.status).toBe(201);
    expect(r.data.token).toMatch(/^kaba_/);
    expect(r.data.token.startsWith(r.data.info.prefix)).toBe(true);
    const read = r.data.token;

    const boards = await bearer(read, 'GET', '/api/boards');
    expect(boards.status).toBe(200);
    expect(((await boards.json()) as { id: string }[]).map((b) => b.id)).toContain(boardId);
    expect((await bearer(read, 'POST', '/api/boards', { title: 'Nein' })).status).toBe(403);
    // Tokens verwalten und Admin nur mit Sitzung
    expect((await bearer(read, 'GET', '/api/me/tokens')).status).toBe(403);
    expect((await bearer(read, 'GET', '/api/admin/settings')).status).toBe(403);

    const w = (await o.post<{ token: string; info: { id: string } }>('/api/me/tokens', { name: 'Schreiben', scope: 'write', expiresInDays: 30 })).data;
    const created = await bearer(w.token, 'POST', `/api/boards/${boardId}/cards`, { columnId: snap.columns[0]!.id, title: 'Per API' });
    expect(created.status).toBe(201);
    expect((await bearer(w.token, 'POST', '/api/me/tokens', { name: 'x', scope: 'write', expiresInDays: null })).status).toBe(403);

    // Widerrufen
    expect((await o.del(`/api/me/tokens/${w.info.id}`)).status).toBe(204);
    expect((await bearer(w.token, 'GET', '/api/boards')).status).toBe(401);
    expect((await bearer('kaba_falschfalschfalschfalsch', 'GET', '/api/boards')).status).toBe(401);

    const list = await o.get<{ name: string; lastUsedAt: string | null }[]>('/api/me/tokens');
    expect(list.data.map((t) => t.name)).toEqual(['Skript']);
    expect(JSON.stringify(list.data)).not.toContain(read);
  });

  it('API-Token: abgelaufen', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    const r = (await o.post<{ token: string; info: { id: string } }>('/api/me/tokens', { name: 'Alt', scope: 'read', expiresInDays: 1 })).data;
    await db.update(schema.apiToken).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiToken.id, r.info.id));
    expect((await bearer(r.token, 'GET', '/api/boards')).status).toBe(401);
  });

  /* ---------- Webhooks ---------- */

  describe('Webhooks', () => {
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    let status = 200;

    beforeAll(async () => {
      const { setWebhookSender } = await import('../src/webhooks.js');
      setWebhookSender(async (url, headers, body) => {
        sent.push({ url, headers, body });
        return { status };
      });
    });
    afterAll(async () => {
      const { setWebhookSender } = await import('../src/webhooks.js');
      setWebhookSender(null);
    });

    it('nur Besitzer; interne Ziele gesperrt', async () => {
      const m = client(app, member.cookie);
      expect((await m.post(`/api/boards/${boardId}/webhooks`, { url: 'https://example.com/hook', events: [] })).status).toBe(403);
      for (const url of ['http://127.0.0.1:8080/x', 'http://localhost/x', 'http://[::1]/x', 'http://169.254.169.254/latest', 'http://10.0.0.5/']) {
        const r = await o.post<{ error: string }>(`/api/boards/${boardId}/webhooks`, { url, events: [] });
        expect(r.status, url).toBe(400);
      }
      expect((await o.post(`/api/boards/${boardId}/webhooks`, { url: 'ftp://example.com/', events: [] })).status).toBe(400);
    });

    it('Reihenfolge, Signatur, Filter, Wiederholung', async () => {
      const { runWebhooks } = await import('../src/webhooks.js');
      const { db, schema } = await import('../src/db/index.js');
      const { eq } = await import('drizzle-orm');
      // 93.184.215.14 = öffentliche Adresse, keine DNS-Auflösung nötig
      const created = await o.post<{ webhook: { id: string; events: string[] }; secret: string }>(`/api/boards/${boardId}/webhooks`, {
        url: 'https://93.184.215.14/hook',
        events: ['card'],
      });
      expect(created.status).toBe(201);
      expect(created.data.secret).toMatch(/^whsec_/);
      const hookId = created.data.webhook.id;
      const secret = created.data.secret;

      // Altes wird nicht nachgeliefert
      await runWebhooks();
      expect(sent).toHaveLength(0);

      const col = snap.columns[0]!.id;
      const a = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Eins' })).data;
      await o.post(`/api/boards/${boardId}/labels`, { name: 'Nicht gewünscht', color: 'red' });
      const b = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Zwei' })).data;
      await runWebhooks();

      const bodies = sent.map((s) => JSON.parse(s.body) as { event: string; seq: number; entityId: string; board: { title: string }; actor: { name: string } });
      expect(bodies.every((x) => x.event.startsWith('card.'))).toBe(true);
      const ids = bodies.map((x) => x.entityId);
      expect(ids.indexOf(a.id)).toBeLessThan(ids.lastIndexOf(b.id));
      const seqs = bodies.map((x) => x.seq);
      expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
      expect(bodies[0]!.board.title).toBe('Akademie');
      expect(bodies[0]!.actor.name).toBe('Owner');

      const s0 = sent[0]!;
      const expected = 'sha256=' + createHmac('sha256', secret).update(`${s0.headers['x-kaba-timestamp']}.${s0.body}`).digest('hex');
      expect(s0.headers['x-kaba-signature']).toBe(expected);
      expect(s0.headers['x-kaba-event']).toBe(bodies[0]!.event);

      // Fehlschlag: Cursor bleibt stehen, später kommt dasselbe Ereignis zuerst
      sent.length = 0;
      status = 500;
      const c = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Drei' })).data;
      await runWebhooks();
      expect(sent).toHaveLength(1);
      let [h] = await db.select().from(schema.webhook).where(eq(schema.webhook.id, hookId));
      expect(h!.failCount).toBe(1);
      expect(h!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
      // Noch nicht fällig → kein neuer Versuch
      await runWebhooks();
      expect(sent).toHaveLength(1);

      status = 200;
      await db.update(schema.webhook).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.webhook.id, hookId));
      await runWebhooks();
      expect(sent).toHaveLength(2);
      expect(sent[1]!.body).toBe(sent[0]!.body); // dasselbe Ereignis
      expect(JSON.parse(sent[1]!.body).entityId).toBe(c.id);
      [h] = await db.select().from(schema.webhook).where(eq(schema.webhook.id, hookId));
      expect(h!.failCount).toBe(0);
      expect(h!.lastStatus).toBe(200);

      const log = await o.get<{ status: number | null; eventType: string }[]>(`/api/webhooks/${hookId}/deliveries`);
      expect(log.data[0]!.status).toBe(200);
      expect(log.data[1]!.status).toBe(500);

      // Test-Ping
      const ping = await o.post<{ status: number; error: string | null }>(`/api/webhooks/${hookId}/test`);
      expect(ping.data).toMatchObject({ status: 200, error: null });
      expect(sent.at(-1)!.headers['x-kaba-event']).toBe('ping');

      // Liste zeigt das Geheimnis nicht
      const list = await o.get(`/api/boards/${boardId}/webhooks`);
      expect(JSON.stringify(list.data)).not.toContain('whsec_');
    });

    it('nach zu vielen Fehlschlägen pausiert', async () => {
      const { runWebhooks, MAX_FAILS } = await import('../src/webhooks.js');
      const { db, schema } = await import('../src/db/index.js');
      const { eq } = await import('drizzle-orm');
      const created = (await o.post<{ webhook: { id: string } }>(`/api/boards/${boardId}/webhooks`, { url: 'https://93.184.215.14/zwei', events: [] })).data;
      await db.update(schema.webhook).set({ failCount: MAX_FAILS - 1 }).where(eq(schema.webhook.id, created.webhook.id));
      status = 503;
      await o.post(`/api/boards/${boardId}/cards`, { columnId: snap.columns[0]!.id, title: 'Vier' });
      await runWebhooks();
      const [h] = await db.select().from(schema.webhook).where(eq(schema.webhook.id, created.webhook.id));
      expect(h!.enabled).toBe(false);
      expect(h!.lastError).toContain('pausiert');
      // Wieder einschalten setzt den Zähler zurück
      status = 200;
      const r = await o.patch<{ enabled: boolean; failCount: number }>(`/api/webhooks/${created.webhook.id}`, { enabled: true });
      expect(r.data).toMatchObject({ enabled: true, failCount: 0 });
    });
  });
});
