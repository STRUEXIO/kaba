import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { Board, BoardSnapshot, BrandingEditState, BrandingValues, Me, ResolvedBranding } from '@kaba/shared';
import { EMPTY_BRANDING } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const V = (p: Partial<BrandingValues>): BrandingValues => ({ ...EMPTY_BRANDING, ...p });

dbDescribe('Erscheinungsbild (0.32)', () => {
  let app: App;
  let admin: Awaited<ReturnType<typeof createUser>>;
  let tadmin: Awaited<ReturnType<typeof createUser>>;
  let member: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;
  let teamId: string;
  let eventBoard: string;
  let plainBoard: string;
  let logoPng: Buffer;
  const A = () => client(app, admin.cookie);

  const upload = async (cookie: string, scope: string, scopeId: string, kind: 'logo' | 'background', buf: Buffer, name = 'logo.png') => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type: 'image/png' }));
    fd.set('kind', kind);
    fd.set('scope', scope);
    fd.set('scopeId', scopeId);
    const res = await app.request('/api/branding/assets', { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    return { status: res.status, data: (await res.json()) as { id: string; url: string; error?: string } };
  };
  const raw = (path: string, cookie?: string) => app.request(path, { headers: cookie ? { cookie } : {} });

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    admin = await createUser('admin@example.com', { first: true, name: 'Ada Admin' });
    tadmin = await createUser('tadmin@example.com', { name: 'Tom Teamadmin' });
    member = await createUser('member@example.com', { name: 'Mia Mitglied' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    teamId = (await A().post<{ id: string }>('/api/teams', { name: 'Geschäftsstelle' })).data.id;
    await A().post(`/api/teams/${teamId}/invitations`, { email: 'tadmin@example.com', role: 'admin', direct: true });
    await A().post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true });
    eventBoard = (await A().post<{ id: string }>('/api/boards', { title: 'Eventforum 2027', teamId })).data.id;
    plainBoard = (await A().post<{ id: string }>('/api/boards', { title: 'Allgemein', teamId })).data.id;
    for (const b of [eventBoard, plainBoard]) await A().post(`/api/boards/${b}/members`, { email: 'member@example.com', role: 'editor' });
    logoPng = await sharp({ create: { width: 400, height: 100, channels: 4, background: { r: 11, g: 114, b: 133, alpha: 1 } } }).png().toBuffer();
  });

  it('Ohne Konfiguration: Standard, Herkunft „default“', async () => {
    const cfg = (await client(app).get<{ branding: ResolvedBranding }>('/api/config')).data;
    expect(cfg.branding).toMatchObject({ logo: null, accent: null, header: 'neutral', logoOrigin: 'default' });
    const snap = (await client(app, member.cookie).get<BoardSnapshot>(`/api/boards/${eventBoard}`)).data;
    expect(snap.branding.accent).toBeNull();
  });

  it('Installation: nur Administration; Logo öffentlich auslieferbar, Metadaten entfernt', async () => {
    expect((await client(app, member.cookie).get('/api/branding/instance')).status).toBe(403);
    expect((await upload(member.cookie, 'instance', '', 'logo', logoPng)).status).toBe(403);
    const up = await upload(admin.cookie, 'instance', '', 'logo', logoPng);
    expect(up.status, JSON.stringify(up.data)).toBe(201);
    // Gefälschter Inhalt
    expect((await upload(admin.cookie, 'instance', '', 'logo', Buffer.from('<svg/>'), 'x.png')).status).toBe(415);
    const st = (await A().get<BrandingEditState>('/api/branding/instance')).data;
    expect(st.version).toBe(0);
    const r = await A().put<BrandingEditState>('/api/branding/instance', { values: V({ logo: { mode: 'custom', main: up.data.id }, accent: { mode: 'custom', hex: '#3B5BDB' } }), version: 0 });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.values.accent).toEqual({ mode: 'custom', hex: '#3b5bdb' });
    // Veralteter Stand → Konflikt
    expect((await A().put('/api/branding/instance', { values: V({}), version: 0 })).status).toBe(409);
    const cfg = (await client(app).get<{ branding: ResolvedBranding }>('/api/config')).data;
    expect(cfg.branding.logo!.ratio).toBe(4);
    const img = await raw(cfg.branding.logo!.main);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/webp');
    expect(img.headers.get('cache-control')).toMatch(/public/);
  });

  it('Team: Administrator pflegt Teamfarbe; Mitglied darf nur lesen; Protokoll', async () => {
    const m = await client(app, member.cookie).get<BrandingEditState>(`/api/teams/${teamId}/branding`);
    expect(m.data.canEdit).toBe(false);
    expect((await client(app, member.cookie).put(`/api/teams/${teamId}/branding`, { values: V({}), version: 0 })).status).toBe(403);
    expect((await client(app, fremd.cookie).get(`/api/teams/${teamId}/branding`)).status).toBe(404);
    const t = client(app, tadmin.cookie);
    const up = await upload(tadmin.cookie, 'team', teamId, 'logo', logoPng);
    expect(up.status).toBe(201);
    const r = await t.put<BrandingEditState>(`/api/teams/${teamId}/branding`, { values: V({ logo: { mode: 'custom', main: up.data.id }, accent: { mode: 'custom', hex: '#0b7285' } }), version: 0 });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.parent.accent).toBe('#3b5bdb');
    expect(r.data.resolved.accentOrigin).toBe('team');
    const proto = (await A().get<{ entries: { action: string }[] }>(`/api/teams/${teamId}/protocol`)).data;
    expect(JSON.stringify(proto)).toContain('team.branding');
  });

  it('Board: Eventlogo ersetzt das Teamlogo, Farbe bleibt vom Team; fremde Asset-IDs abgelehnt (B02, T01)', async () => {
    const teamAsset = (await A().get<BrandingEditState>(`/api/teams/${teamId}/branding`)).data.values.logo;
    const teamLogo = teamAsset.mode === 'custom' ? teamAsset.main : '';
    // Bearbeiter dürfen das gemeinsame Erscheinungsbild nicht ändern
    expect((await client(app, member.cookie).put(`/api/boards/${eventBoard}/branding`, { values: V({}), version: 0 })).status).toBe(403);
    expect((await upload(member.cookie, 'board', eventBoard, 'logo', logoPng)).status).toBe(403);
    // Teamlogo als Boardlogo eintragen → gehört nicht zur Ebene
    expect((await A().put(`/api/boards/${eventBoard}/branding`, { values: V({ logo: { mode: 'custom', main: teamLogo } }), version: 0 })).status).toBe(400);
    const up = await upload(admin.cookie, 'board', eventBoard, 'logo', logoPng);
    const bg = await upload(admin.cookie, 'board', eventBoard, 'background', logoPng);
    expect((await A().put(`/api/boards/${eventBoard}/branding`, { values: V({ logo: { mode: 'custom', main: bg.data.id } }), version: 0 })).status).toBe(400);
    const r = await A().put<BrandingEditState>(`/api/boards/${eventBoard}/branding`, { values: V({ logo: { mode: 'custom', main: up.data.id }, header: 'tinted' }), version: 0 });
    expect(r.status).toBe(200);
    const snap = (await client(app, member.cookie).get<BoardSnapshot>(`/api/boards/${eventBoard}`)).data;
    expect(snap.branding).toMatchObject({ logoOrigin: 'board', accent: '#0b7285', accentOrigin: 'team', header: 'tinted' });
    expect(snap.branding.logo!.main).toContain(up.data.id);
    expect(snap.branding.logo!.main).toContain(`b=${eventBoard}`);
    // Zweites Board folgt dem Team
    const plain = (await client(app, member.cookie).get<BoardSnapshot>(`/api/boards/${plainBoard}`)).data;
    expect(plain.branding.logo!.main).toContain(teamLogo);
    expect(plain.branding.logoOrigin).toBe('team');
    // „Kein Logo“ bleibt ohne Logo
    const v2 = (await A().get<BrandingEditState>(`/api/boards/${plainBoard}/branding`)).data.version;
    await A().put(`/api/boards/${plainBoard}/branding`, { values: V({ logo: { mode: 'none' } }), version: v2 });
    expect((await client(app, member.cookie).get<ResolvedBranding>(`/api/boards/${plainBoard}/branding/resolved`)).data.logo).toBeNull();
    // Zurücksetzen stellt die Vererbung wieder her
    await A().put(`/api/boards/${plainBoard}/branding`, { values: V({}), version: v2 + 1 });
    expect((await client(app, member.cookie).get<ResolvedBranding>(`/api/boards/${plainBoard}/branding/resolved`)).data.logoOrigin).toBe('team');
  });

  it('Auslieferung nur im autorisierten Kontext (A01 Freigabe)', async () => {
    const snap = (await client(app, member.cookie).get<BoardSnapshot>(`/api/boards/${eventBoard}`)).data;
    const url = snap.branding.logo!.main;
    expect((await raw(url, member.cookie)).status).toBe(200);
    expect((await raw(url, fremd.cookie)).status).toBe(404);
    expect((await raw(url)).status).toBe(404);
    // Board-Kontext, in dessen Gestaltung das Bild nicht vorkommt
    const plainUrl = url.replace(eventBoard, plainBoard);
    expect((await raw(plainUrl, member.cookie)).status).toBe(404);
    // Geerbtes Teamlogo über den Boardkontext – auch ohne Teammitgliedschaft
    await A().post(`/api/boards/${plainBoard}/members`, { email: 'fremd@example.com', role: 'viewer' });
    const plain = (await client(app, fremd.cookie).get<BoardSnapshot>(`/api/boards/${plainBoard}`)).data;
    expect((await raw(plain.branding.logo!.main, fremd.cookie)).status).toBe(200);
    // Zugang entzogen → keine Bilder mehr
    const del = await A().del(`/api/boards/${plainBoard}/members/${fremd.id}`);
    expect(del.status).toBeLessThan(300);
    expect((await raw(plain.branding.logo!.main, fremd.cookie)).status).toBe(404);
    // Unbekannte Variante
    expect((await raw(url.replace(/\/h\d+/, '/x1'), member.cookie)).status).toBe(404);
    expect((await raw(url.replace(/\/h\d+/, '/h999'), member.cookie)).status).toBe(404);
  });

  it('Board-Liste zeigt Logo und Farbe aus Team bzw. Board', async () => {
    const list = (await client(app, member.cookie).get<Board[]>('/api/boards')).data;
    const ev = list.find((b) => b.id === eventBoard)!;
    expect(ev.brand?.logo).toContain(`b=${eventBoard}`);
    expect(ev.brand?.accent).toBe('#0b7285');
  });

  it('Persönliche Darstellung', async () => {
    const m = client(app, member.cookie);
    expect((await m.get<Me>('/api/me')).data.appearance).toEqual({ theme: 'system', hideDecor: false });
    expect((await m.put('/api/me/appearance', { theme: 'dark', hideDecor: true })).status).toBe(200);
    expect((await m.get<Me>('/api/me')).data.appearance).toEqual({ theme: 'dark', hideDecor: true });
    expect((await m.put('/api/me/appearance', { theme: 'lila', hideDecor: true })).status).toBe(400);
  });

  it('Einstiege (0.33): Gastlink, Einladung, öffentliches und internes Formular zeigen nur Logo und Farbe (S01, A04)', async () => {
    // Gastlink
    const l = (await A().post<{ url: string }>(`/api/boards/${eventBoard}/share-links`, { name: 'Agentur', role: 'viewer', expiresInDays: null })).data;
    const token = l.url.split('/g/')[1]!;
    const prev = (await client(app).get<{ brand: { logo: { main: string }; accent: string } }>(`/api/share/${token}`)).data;
    expect(prev.brand.accent).toBe('#0b7285');
    expect(prev.brand.logo.main).toContain(`l=${token}`);
    expect(JSON.stringify(prev.brand)).not.toContain('background');
    expect((await raw(prev.brand.logo.main)).status).toBe(200);
    expect((await raw(prev.brand.logo.main.replace(token, token.slice(0, -2) + 'xx'))).status).toBe(404);
    // Link widerrufen → Bild weg
    const links = (await A().get<{ id: string }[]>(`/api/boards/${eventBoard}/share-links`)).data;
    await A().del(`/api/share-links/${links[0]!.id}`);
    expect((await raw(prev.brand.logo.main)).status).toBe(404);
    // Einladung
    const { db } = await import('../src/db/index.js');
    const { upsertInvitation } = await import('../src/routes/invites.js');
    const inv = await db.transaction((tx) => upsertInvitation(tx, { boardId: eventBoard, email: 'neu@example.com', role: 'viewer', invitedBy: admin.id }));
    const ip = (await client(app).get<{ brand: { logo: { main: string } } }>(`/api/invitations/${inv}`)).data;
    expect((await raw(ip.brand.logo.main)).status).toBe(200);
    // Öffentliches Formular
    const cols = (await A().get<BoardSnapshot>(`/api/boards/${eventBoard}`)).data.columns;
    const f = (await A().post<{ id: string }>(`/api/boards/${eventBoard}/forms`, { title: 'Anmeldung', template: 'anfrage', columnId: cols[0]!.id })).data;
    await A().put(`/api/forms/${f.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [member.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null, publicEnabled: true });
    const det = (await A().get<{ draftRevision: number; publicUrl: string }>(`/api/forms/${f.id}`)).data;
    expect((await A().post(`/api/forms/${f.id}/publish`, { revision: det.draftRevision })).status).toBe(200);
    const ft = det.publicUrl.split('/formular/')[1]!;
    const pub = (await client(app).get<{ brand: { logo: { main: string }; accent: string } }>(`/api/public/forms/${ft}`)).data;
    expect(pub.brand.accent).toBe('#0b7285');
    expect((await raw(pub.brand.logo.main)).status).toBe(200);
    // Internes Formular: nur für Freigegebene
    const fill = (await client(app, member.cookie).get<{ brand: { logo: { main: string } } }>(`/api/forms/${f.id}/fill`)).data;
    expect(fill.brand.logo.main).toContain(`f=${f.id}`);
    expect((await raw(fill.brand.logo.main, member.cookie)).status).toBe(200);
    expect((await raw(fill.brand.logo.main, fremd.cookie)).status).toBe(404);
    // Öffentlich ausgeschaltet → Bild über den Formularlink weg
    await A().put(`/api/forms/${f.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [member.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null, publicEnabled: false });
    expect((await raw(pub.brand.logo.main)).status).toBe(404);
  });

  it('Hintergrundbild: Varianten, Fokuspunkt und Ersatzfarbe; fehlendes Bild fällt auf die Farbe zurück (V05)', async () => {
    const big = await sharp({ create: { width: 2000, height: 1200, channels: 3, background: { r: 200, g: 220, b: 240 } } }).jpeg().toBuffer();
    const up = await upload(admin.cookie, 'board', eventBoard, 'background', big, 'bg.jpg');
    expect(up.status, JSON.stringify(up.data)).toBe(201);
    const v = (await A().get<BrandingEditState>(`/api/boards/${eventBoard}/branding`)).data;
    const values = { ...v.values, background: { mode: 'image', image: up.data.id, color: '#dee2e6', focusX: 50, focusY: 0, dim: 'calm' } };
    expect((await A().put(`/api/boards/${eventBoard}/branding`, { values, version: v.version })).status).toBe(200);
    const r = (await client(app, member.cookie).get<ResolvedBranding>(`/api/boards/${eventBoard}/branding/resolved`)).data;
    expect(r.background).toMatchObject({ mode: 'image', focusY: 0, dim: 'calm', color: '#dee2e6' });
    const urls = (r.background as { urls: Record<string, string> }).urls;
    expect(Object.keys(urls).sort()).toEqual(['w1600', 'w960']);
    const res = await raw(urls.w960!, member.cookie);
    expect(res.status).toBe(200);
    expect((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width).toBe(960);
    // Hintergrund taucht in Einstiegsseiten nicht auf
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    await db.delete(schema.brandingAsset).where(eq(schema.brandingAsset.id, up.data.id));
    const r2 = (await client(app, member.cookie).get<ResolvedBranding>(`/api/boards/${eventBoard}/branding/resolved`)).data;
    expect(r2.background).toEqual({ mode: 'solid', color: '#dee2e6' });
  });
});
