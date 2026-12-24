import { beforeAll, expect, it } from 'vitest';
import type { FormDetail, FormPublicFillState, FormSubmissionView, FormSubmitResult, FormSummary, FormWaitlistEntry } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const ORIGIN = 'http://localhost:3999';

dbDescribe('Warteliste und Einbetten (0.108)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let editor: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let form: FormDetail;
  let token: string;
  let dbMod: typeof import('../src/db/index.js');
  const o = () => client(app, owner.cookie);
  const reload = async () => (form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data);
  const settings = (extra: Record<string, unknown>) =>
    o().put<FormSummary>(`/api/forms/${form.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null, publicEnabled: true, ...extra });
  const wait = async () => (await o().get<FormWaitlistEntry[]>(`/api/forms/${form.id}/waitlist`)).data;

  let ip = 10;
  /** Besucher ohne Cookie: hält den Schlüssel wie eine eingebettete Seite */
  async function visitor() {
    const addr = `203.0.113.${ip++}`;
    let key = '';
    const req = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(path, {
        method,
        headers: { origin: ORIGIN, 'x-real-ip': addr, ...(key ? { 'x-kaba-formular': key } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, data: (text ? JSON.parse(text) : null) as T };
    };
    const load = async () => {
      const r = await req<FormPublicFillState>('GET', `/api/public/forms/${token}?einbetten=1`);
      if (r.data.sessionKey) key = r.data.sessionKey;
      return r;
    };
    const first = await load();
    return { req, load, first, get key() { return key; } };
  }
  const backdate = async () => {
    const { db, schema } = dbMod;
    await db.update(schema.formSession).set({ createdAt: new Date(Date.now() - 60_000) });
  };
  let n = 0;
  async function submit(v: Awaited<ReturnType<typeof visitor>>, name: string) {
    return v.req<FormSubmitResult>('POST', `/api/public/forms/${token}/submit`, {
      answers: { betreff: name, text: 'Ich möchte mitmachen.', dringend: false, name, email: `${name.toLowerCase()}@example.org` },
      attempt: `versuch-${String(++n).padStart(4, '0')}`,
    });
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    dbMod = await import('../src/db/index.js');
    owner = await createUser('owner@example.com', { first: true, name: 'Olga Owner' });
    editor = await createUser('editor@example.com', { name: 'Eddi Editor' });
    boardId = (await o().post<{ id: string }>('/api/boards', { title: 'Kurse' })).data.id;
    await o().post(`/api/boards/${boardId}/members`, { email: 'editor@example.com', role: 'editor' });
    const columnId = (await o().post<{ id: string }>(`/api/boards/${boardId}/columns`, { title: 'Eingang' })).data.id;
    const r = await o().post<FormSummary>(`/api/boards/${boardId}/forms`, { title: 'Kursanmeldung', template: 'anfrage', columnId });
    form = (await o().get<FormDetail>(`/api/forms/${r.data.id}`)).data;
    expect((await settings({ maxSubmissions: 2, waitlist: true })).status).toBe(200);
    await reload();
    token = form.publicUrl!.split('/').pop()!;
    expect((await o().post(`/api/forms/${form.id}/publish`, { revision: form.draftRevision })).status).toBe(200);
  });

  it('Eingebettet: Schlüssel statt Cookie, der Entwurf bleibt daran hängen', async () => {
    const v = await visitor();
    expect(v.first.headers.get('set-cookie')).toBeNull();
    expect(v.key.length).toBeGreaterThan(20);
    const s = await v.req('PUT', `/api/public/forms/${token}/session`, { answers: { betreff: 'Entwurf' }, revision: v.first.data.session!.revision });
    expect(s.status).toBe(200);
    const again = await v.load();
    expect(again.data.session!.answers).toMatchObject({ betreff: 'Entwurf' });
    expect(again.data.sessionKey).toBeUndefined();
    // Falscher Schlüssel: neuer leerer Entwurf, kein fremder
    const wrong = await v.req<FormPublicFillState>('GET', `/api/public/forms/${token}?einbetten=1`, undefined, { 'x-kaba-formular': 'x'.repeat(43) });
    expect(wrong.data.session!.answers).toEqual({});
    // Ohne `einbetten` nie ein Schlüssel in der Antwort
    const plain = await app.request(`/api/public/forms/${token}`, { headers: { 'x-real-ip': '203.0.113.99' } });
    expect(((await plain.json()) as FormPublicFillState).sessionKey).toBeUndefined();
    expect(plain.headers.get('set-cookie')).toMatch(/HttpOnly/i);
  });

  it('Gleichzeitig abgesendet: genau zwei Plätze, der Rest wartet in Reihenfolge', async () => {
    const vs = [];
    for (let i = 0; i < 5; i++) vs.push(await visitor());
    expect(vs[0]!.first.data.waitlist).toBe(false);
    await backdate();
    const rs = await Promise.all(vs.map((v, i) => submit(v, ['Ada', 'Ben', 'Cem', 'Dora', 'Emil'][i]!)));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(rs.map((r) => r.data.waitlist ?? 0).sort()).toEqual([0, 0, 1, 2, 3]);
    await reload();
    expect(form).toMatchObject({ submissionCount: 5, placesTaken: 2, waiting: 3 });
    const w = await wait();
    expect(w).toHaveLength(3);
    expect(w.map((x) => x.number)).toEqual([...w.map((x) => x.number)].sort());
    const { data: board } = await o().get<{ labels: { id: string; name: string }[]; cards: { id: string; labelIds: string[] }[] }>(`/api/boards/${boardId}`);
    const label = board.labels.filter((l) => l.name === 'Warteliste');
    expect(label).toHaveLength(1);
    expect(board.cards.filter((c) => c.labelIds.includes(label[0]!.id)).map((c) => c.id).sort()).toEqual(w.map((x) => x.cardId).sort());
    expect((await visitor()).first.data).toMatchObject({ closed: null, waitlist: true });
  });

  it('Nachrücken: Label weg, Verlaufseintrag, Automation greift, die anderen rücken auf', async () => {
    const { data: board } = await o().get<{ labels: { id: string; name: string }[] }>(`/api/boards/${boardId}`);
    const label = board.labels.find((l) => l.name === 'Warteliste')!;
    const [first, second] = await wait();
    const e = client(app, editor.cookie);
    expect((await e.post(`/api/forms/${form.id}/waitlist/${first!.id}/promote`)).status).toBeGreaterThanOrEqual(400);
    expect((await e.get(`/api/forms/${form.id}/waitlist`)).status).toBeGreaterThanOrEqual(400);
    expect((await o().post(`/api/forms/${form.id}/waitlist/${first!.id}/promote`)).status).toBe(204);
    expect((await o().post(`/api/forms/${form.id}/waitlist/${first!.id}/promote`)).status).toBe(409);
    const { db, schema } = dbMod;
    expect((await db.select().from(schema.cardLabel)).some((x) => x.cardId === first!.cardId && x.labelId === label.id)).toBe(false);
    expect(JSON.stringify(await db.select().from(schema.cardActivity))).toContain('nachgerückt');
    const view = (await o().get<FormSubmissionView>(`/api/cards/${second!.cardId}/submission`)).data;
    expect(view).toMatchObject({ waitlist: 1, canManage: true });
    expect((await e.get<FormSubmissionView>(`/api/cards/${second!.cardId}/submission`)).data.canManage).toBe(false);
    await reload();
    expect(form).toMatchObject({ placesTaken: 3, waiting: 2 });
  });

  it('Niemand überholt: Auch mit freiem Platz kommen Neue hinter die Wartenden', async () => {
    await settings({ maxSubmissions: 10, waitlist: true });
    const v = await visitor();
    expect(v.first.data.waitlist).toBe(true);
    await backdate();
    expect((await submit(v, 'Fee')).data.waitlist).toBe(3);
    // Archivierte Karten warten nicht mehr; sind alle weg, gibt es wieder normale Plätze
    for (const w of await wait()) expect((await o().del(`/api/cards/${w.cardId}`)).status).toBeLessThan(300);
    expect(await wait()).toHaveLength(0);
    const g = await visitor();
    expect(g.first.data.waitlist).toBe(false);
    await backdate();
    expect((await submit(g, 'Gero')).data.waitlist).toBeNull();
  });

  it('Ohne Warteliste ist bei der Höchstzahl Schluss; ohne Höchstzahl gibt es keine', async () => {
    await settings({ maxSubmissions: 1, waitlist: false });
    expect((await visitor()).first.data.closed).toBeTruthy();
    await settings({ maxSubmissions: null, waitlist: true });
    expect((await reload()).waitlist).toBe(false);
  });

  it('Einbetten nur auf eingetragenen Seiten und nur solange das Formular offen ist', async () => {
    const page = () => app.request(`/formular/${token}`);
    const blocked = async () => {
      const r = await page();
      expect(r.headers.get('x-frame-options')).toBeTruthy();
      expect(r.headers.get('content-security-policy') ?? '').not.toContain('https://www.beispiel.de');
    };
    await blocked();
    for (const bad of ['http://beispiel.de', 'https://*.beispiel.de', 'https://beispiel.de/pfad', "https://a.de; script-src 'unsafe-inline'"]) expect((await settings({ embedOrigins: [bad] })).status, bad).toBe(400);
    expect((await settings({ embedOrigins: ['https://www.beispiel.de'] })).status).toBe(200);
    const r = await page();
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'self' https://www.beispiel.de");
    expect(r.headers.get('content-security-policy')!.match(/frame-ancestors/g)).toHaveLength(1);
    expect(r.headers.get('x-frame-options')).toBeNull();
    for (const p of ['/', '/formular/falsch', `/b/${boardId}`]) expect((await app.request(p)).headers.get('x-frame-options'), p).toBeTruthy();
    await o().post(`/api/forms/${form.id}/pause`);
    await blocked();
  });
});
