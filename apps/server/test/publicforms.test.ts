import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FormDetail, FormPublicFillState, FormSummary } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000970485973000003e8000003e801b57b526b0000000d494441540899636060606000000005000187a14ed40000000049454e44ae426082',
  'hex',
);
const ORIGIN = 'http://localhost:3999';

dbDescribe('Öffentliche Formulare (0.31)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let editor: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let columnId: string;
  let form: FormDetail;
  let token: string;
  let dbMod: typeof import('../src/db/index.js');
  let scanMod: typeof import('../src/scan.js');
  const o = () => client(app, owner.cookie);
  const answers = { betreff: 'Frage zum Kurs', text: 'Wann beginnt der Kurs?', dringend: false, name: 'Alex Beispiel', email: 'alex@example.org' };

  /** Besucher ohne Konto: eigenes Cookie, eigene Adresse */
  function visitor(ip = '203.0.113.7') {
    let jar = '';
    const req = async <T = unknown>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const isForm = body instanceof FormData;
      const res = await app.request(path, {
        method,
        headers: {
          ...(jar ? { cookie: jar } : {}),
          ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}),
          origin: ORIGIN,
          'x-real-ip': ip,
          ...extra,
        },
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        redirect: 'manual',
      });
      const set = res.headers.getSetCookie().map((c) => c.split(';')[0]!);
      if (set.length) jar = set.join('; ');
      const text = await res.text();
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        /* Text */
      }
      return { status: res.status, data: data as T, headers: res.headers };
    };
    return {
      req,
      get jar() {
        return jar;
      },
      set jar(v: string) {
        jar = v;
      },
      load: (t = token, q = '') => req<FormPublicFillState>('GET', `/api/public/forms/${t}${q}`),
    };
  }
  const backdate = async () => {
    const { db, schema } = dbMod;
    await db.update(schema.formSession).set({ createdAt: new Date(Date.now() - 60_000) });
  };
  const outbox = async () => {
    const { db, schema } = dbMod;
    return db.select().from(schema.mailOutbox);
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    dbMod = await import('../src/db/index.js');
    scanMod = await import('../src/scan.js');
    owner = await createUser('owner@example.com', { first: true, name: 'Olga Owner' });
    editor = await createUser('editor@example.com', { name: 'Eddi Editor' });
    boardId = (await o().post<{ id: string }>('/api/boards', { title: 'Anfragen' })).data.id;
    await o().post(`/api/boards/${boardId}/members`, { email: 'editor@example.com', role: 'editor' });
    columnId = (await o().post<{ id: string }>(`/api/boards/${boardId}/columns`, { title: 'Eingang' })).data.id;
    const { setSetting } = await import('../src/settings.js');
    await setSetting(
      'smtp',
      { enabled: true, host: 'smtp.test', port: 587, security: 'starttls', username: '', passwordEnc: null, fromEmail: 'kaba@test', fromName: 'KaBa', replyTo: '', allowSelfSigned: false },
      null,
    );
    const r = await o().post<FormSummary>(`/api/boards/${boardId}/forms`, { title: 'Kursanfrage', template: 'anfrage', columnId });
    form = (await o().get<FormDetail>(`/api/forms/${r.data.id}`)).data;
  });
  afterAll(() => scanMod.setScanner(null));

  const settings = (extra: Record<string, unknown>) =>
    o().put<FormSummary>(`/api/forms/${form.id}/settings`, {
      access: { allTeam: false, groupIds: [], userIds: [] },
      opensAt: null,
      closesAt: null,
      closedMessage: null,
      maxSubmissions: null,
      ...extra,
    });

  it('Öffentlich einschalten erzeugt einen Link; Veröffentlichen ohne internen Zugang möglich', async () => {
    const s = await settings({ publicEnabled: true, notify: { userIds: [editor.id], groupIds: [] } });
    expect(s.status).toBe(200);
    form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    expect(form.publicEnabled).toBe(true);
    expect(form.publicUrl).toMatch(/\/formular\/[A-Za-z0-9_-]{20,}$/);
    token = form.publicUrl!.split('/').pop()!;
    // Noch nicht veröffentlicht → geschlossen
    const v = visitor();
    expect((await v.load()).data.closed).toBeTruthy();
    const p = await o().post(`/api/forms/${form.id}/publish`, { revision: form.draftRevision });
    expect(p.status, JSON.stringify(p.data)).toBe(200);
    // Falscher Link → 404, ohne Hinweis auf das Board
    expect((await v.load('x'.repeat(32))).status).toBe(404);
  });

  it('Laden gibt nur die öffentliche Darstellung aus und setzt ein HttpOnly-Cookie', async () => {
    const v = visitor();
    const r = await v.load();
    expect(r.status).toBe(200);
    expect(r.data.closed).toBeNull();
    expect(r.data.definition!.pages.length).toBe(1);
    const json = JSON.stringify(r.data);
    expect(json).not.toContain('mapping');
    expect(json).not.toContain(columnId);
    expect(json).not.toContain(boardId);
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect(r.headers.get('set-cookie')).toMatch(/Path=\/api\/public\/forms/);
    // Zweiter Aufruf mit Cookie: dieselbe Sitzung
    const save = await v.req<{ revision: number }>('PUT', `/api/public/forms/${token}/session`, { answers: { betreff: 'Entwurf' }, revision: r.data.session!.revision });
    expect(save.status).toBe(200);
    const again = await v.load();
    expect(again.data.session!.answers).toMatchObject({ betreff: 'Entwurf' });
    // Fremde Herkunft darf nicht schreiben
    const bad = await v.req('PUT', `/api/public/forms/${token}/session`, { answers: {}, revision: save.data.revision }, { origin: 'https://boese.example' });
    expect(bad.status).toBe(403);
  });

  it('Schnelle Abgabe und Fangfeld lösen die Rechenfrage aus; danach entsteht genau eine Karte ohne Ersteller (D02)', async () => {
    const v = visitor('203.0.113.20');
    await v.load();
    let r = await v.req<{ challenge?: string }>('POST', `/api/public/forms/${token}/submit`, { answers, attempt: 'versuch-0001' });
    expect(r.status).toBe(428);
    const m = /(\d+) plus (\d+)/.exec(r.data.challenge!)!;
    r = await v.req('POST', `/api/public/forms/${token}/submit`, { answers, attempt: 'versuch-0001', challenge: '999' });
    expect(r.status).toBe(428);
    const m2 = /(\d+) plus (\d+)/.exec((r.data as { challenge: string }).challenge)!;
    const sum = Number(m2[1]) + Number(m2[2]);
    void m;
    const ok = await v.req<{ number: string; cardId: string; confirmation: string }>('POST', `/api/public/forms/${token}/submit`, { answers, attempt: 'versuch-0001', challenge: String(sum) });
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    expect(ok.data.number).toMatch(/^E-\d{4}$/);
    expect(ok.data.cardId).toBe('');
    // Wiederholung: dieselbe Bestätigung, keine zweite Karte
    const again = await v.req<{ number: string }>('POST', `/api/public/forms/${token}/submit`, { answers, attempt: 'versuch-0001' });
    expect(again.status).toBe(201);
    expect(again.data.number).toBe(ok.data.number);
    const snap = (await o().get<{ cards: { title: string; createdBy?: string | null }[] }>(`/api/boards/${boardId}`)).data;
    expect(snap.cards.filter((c) => c.title === 'Frage zum Kurs').length).toBe(1);
    // Meldung an die eingetragene Person
    const n = (await client(app, editor.cookie).get<{ notifications: { type: string; text: string }[] }>('/api/notifications')).data;
    expect(n.notifications.some((x) => x.type === 'form' && x.text.includes(ok.data.number))).toBe(true);
  });

  it('Fangfeld gefüllt → Rechenfrage auch bei langsamer Abgabe', async () => {
    const v = visitor('203.0.113.21');
    await v.load();
    await backdate();
    const r = await v.req('POST', `/api/public/forms/${token}/submit`, { answers, attempt: 'versuch-0002', website: 'http://spam.example' });
    expect(r.status).toBe(428);
  });

  it('Bestätigungsmail erst nach Klick auf den Prüflink; ohne Inhalte', async () => {
    const v = visitor('203.0.113.22');
    await v.load();
    await backdate();
    const ok = await v.req<{ number: string }>('POST', `/api/public/forms/${token}/submit`, { answers: { ...answers, betreff: 'Bitte bestätigen' }, attempt: 'versuch-0003' });
    expect(ok.status, JSON.stringify(ok.data)).toBe(201);
    const before = (await outbox()).length;
    const c = await v.req('POST', `/api/public/forms/${token}/confirmation`, { email: 'alex@example.org' });
    expect(c.status).toBe(200);
    const mails = await outbox();
    expect(mails.length).toBe(before + 1);
    const check = mails.at(-1)!;
    expect(check.subject).toMatch(/bestätige/);
    expect(check.text).not.toContain('Bitte bestätigen');
    const link = /\/api\/public\/form-confirm\/([A-Za-z0-9_-]+)/.exec(check.text)!;
    const res = await v.req('GET', link[0]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/formular-bestaetigt?ok=1');
    const after = await outbox();
    expect(after.length).toBe(before + 2);
    expect(after.at(-1)!.subject).toContain(ok.data.number);
    expect(after.at(-1)!.text).not.toContain('Wann beginnt');
    // Zweiter Klick: keine weitere Mail
    await v.req('GET', link[0]);
    expect((await outbox()).length).toBe(before + 2);
    // Höchstens drei Anforderungen
    await v.req('POST', `/api/public/forms/${token}/confirmation`, { email: 'alex@example.org' });
    await v.req('POST', `/api/public/forms/${token}/confirmation`, { email: 'alex@example.org' });
    expect((await v.req('POST', `/api/public/forms/${token}/confirmation`, { email: 'alex@example.org' })).status).toBe(429);
  });

  it('Fortsetzen auf anderem Gerät: Link einmal gültig, übernimmt den Entwurf', async () => {
    const a = visitor('203.0.113.30');
    const st = await a.load();
    await a.req('PUT', `/api/public/forms/${token}/session`, { answers: { betreff: 'Unterwegs begonnen' }, revision: st.data.session!.revision });
    const before = (await outbox()).length;
    expect((await a.req('POST', `/api/public/forms/${token}/resume`, { email: 'alex@example.org' })).status).toBe(200);
    const mail = (await outbox()).at(-1)!;
    expect((await outbox()).length).toBe(before + 1);
    expect(mail.text).not.toContain('Unterwegs begonnen');
    const resume = /fortsetzen=([A-Za-z0-9_-]+)/.exec(mail.text)![1]!;
    const b = visitor('198.51.100.4');
    const r = await b.load(token, `?fortsetzen=${resume}`);
    expect(r.data.resumed).toBe(true);
    expect(r.data.session!.answers).toMatchObject({ betreff: 'Unterwegs begonnen' });
    // Altes Gerät hat keinen Zugriff mehr auf diesen Entwurf, zweite Nutzung des Links wirkungslos
    expect((await a.req('PUT', `/api/public/forms/${token}/session`, { answers: {}, revision: 1 })).status).toBe(410);
    const c = visitor('198.51.100.5');
    const r2 = await c.load(token, `?fortsetzen=${resume}`);
    expect(r2.data.resumed).toBe(false);
    expect(r2.data.session!.answers).toEqual({});
  });

  it('Dateifrage: ohne Scanner nicht veröffentlichbar; mit Scanner Bilder neu geschrieben, Befund abgelehnt (D01)', async () => {
    const def = structuredClone(form.draft);
    def.pages[0]!.items.push({ kind: 'question', id: 'datei', type: 'file', label: 'Anhang', accept: ['image'], maxFiles: 2 } as never);
    const save = await o().put<{ revision: number }>(`/api/forms/${form.id}/draft`, { definition: def, revision: form.draftRevision });
    expect(save.status).toBe(200);
    let p = await o().post<{ details?: { issues: { message: string }[] } }>(`/api/forms/${form.id}/publish`, { revision: save.data.revision });
    expect(p.status).toBe(422);
    expect(JSON.stringify(p.data)).toMatch(/Virenpr|Dateipr/);
    let verdict: 'clean' | 'infected' = 'clean';
    scanMod.setScanner(async () => verdict);
    p = await o().post(`/api/forms/${form.id}/publish`, { revision: save.data.revision });
    expect(p.status, JSON.stringify(p.data)).toBe(200);
    form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    const v = visitor('203.0.113.40');
    await v.load();
    const up = (name = 'bild.png', buf = PNG, type = 'image/png') => {
      const fd = new FormData();
      fd.set('file', new File([buf], name, { type }));
      fd.set('key', 'datei');
      return v.req<{ id: string }>('POST', `/api/public/forms/${token}/uploads`, fd);
    };
    const u = await up();
    expect(u.status, JSON.stringify(u.data)).toBe(201);
    expect((await v.req('GET', `/api/public/forms/${token}/uploads/${u.data.id}`)).status).toBe(200);
    // Fremde Sitzung sieht die Datei nicht
    const w = visitor('203.0.113.41');
    await w.load();
    expect((await w.req('GET', `/api/public/forms/${token}/uploads/${u.data.id}`)).status).toBe(404);
    // Falscher Inhalt trotz Bildendung
    expect((await up('fake.png', Buffer.from('<script>alert(1)</script>'), 'image/png')).status).toBe(415);
    verdict = 'infected';
    expect((await up()).status).toBe(422);
    verdict = 'clean';
  });

  it('Ratenlimit: zu viele Abgaben → 429 mit Retry-After; Tageskontingent', async () => {
    await settings({ publicEnabled: true, dailyLimit: 1 });
    const v = visitor('203.0.113.50');
    await v.load();
    await backdate();
    // Heute gab es schon Einsendungen → Kontingent erschöpft
    const r = await v.req('POST', `/api/public/forms/${token}/submit`, { answers: { ...answers, datei: [] }, attempt: 'versuch-0050' });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    await settings({ publicEnabled: true, dailyLimit: null });
  });

  it('Link ersetzen macht alten Link und seine Sitzungen ungültig (A03)', async () => {
    const v = visitor('203.0.113.60');
    await v.load();
    const r = await o().post<{ publicUrl: string }>(`/api/forms/${form.id}/link`);
    const neu = r.data.publicUrl.split('/').pop()!;
    expect(neu).not.toBe(token);
    expect((await v.load()).status).toBe(404);
    expect((await v.req('PUT', `/api/public/forms/${neu}/session`, { answers: {}, revision: 1 })).status).toBe(410);
    token = neu;
    expect((await v.load()).data.closed).toBeNull();
  });

  it('Pausiert, ausgeschaltet oder Veröffentlichende ohne Besitzrecht → geschlossen', async () => {
    const v = visitor('203.0.113.70');
    await o().post(`/api/forms/${form.id}/pause`);
    expect((await v.load()).data.closed).toMatch(/keine Einsendungen/);
    await o().post(`/api/forms/${form.id}/resume`);
    expect((await v.load()).data.closed).toBeNull();
    // Veröffentlichende Person verliert Besitzrecht
    const { db, schema } = dbMod;
    const { eq } = await import('drizzle-orm');
    await db.update(schema.boardForm).set({ publishedBy: editor.id }).where(eq(schema.boardForm.id, form.id));
    expect((await v.load()).data.closed).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    const [row] = await db.select().from(schema.boardForm).where(eq(schema.boardForm.id, form.id));
    expect(row!.status).toBe('paused');
    expect(row!.pauseReason).toBe('owner_lost');
    await o().post(`/api/forms/${form.id}/resume`);
    await settings({ publicEnabled: false });
    expect((await v.load()).status).toBe(404);
  });

  it('Spalte löschen, die ein Formular nutzt: Warnung, nach Bestätigung Reparatur nötig', async () => {
    const del = await o().del<{ details?: { formDeps: { id: string }[] } }>(`/api/columns/${columnId}`);
    expect(del.status).toBe(409);
    expect(del.data.details!.formDeps.map((d) => d.id)).toContain(form.id);
    // Karten der Spalte archivieren (sonst verweigert das Löschen)
    const { db, schema } = dbMod;
    const { eq } = await import('drizzle-orm');
    await db.update(schema.card).set({ archivedAt: new Date() }).where(eq(schema.card.columnId, columnId));
    const ok = await o().del(`/api/columns/${columnId}?formulare=bestaetigt`);
    expect([200, 204]).toContain(ok.status);
    const f = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    expect(f.repairIssues.join(' ')).toMatch(/Eingang/);
  });
});
