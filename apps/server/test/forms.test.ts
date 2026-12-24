import { beforeAll, expect, it } from 'vitest';
import type { FormDetail, FormFillState, FormSummary, FormSubmitResult } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = {
  columns: { id: string; title: string }[];
  labels: { id: string; name: string }[];
  fields: { id: string; name: string; type: string }[];
  cards: { id: string; title: string; columnId: string; labelIds: string[]; assigneeIds: string[]; custom: Record<string, unknown>; priority: number }[];
};
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6300010000050001' + '0d0a2db40000000049454e44ae426082',
  'hex',
);

dbDescribe('Formulare (0.30)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let editor: Awaited<ReturnType<typeof createUser>>;
  let sender: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let snap: Snap;
  let form: FormDetail;
  const o = () => client(app, owner.cookie);
  const s = () => client(app, sender.cookie);

  const upload = async (cookie: string, sessionId: string, key: string, buf: Buffer, name = 'motiv.png', type = 'image/png') => {
    const fd = new FormData();
    fd.set('file', new File([buf], name, { type }));
    fd.set('key', key);
    const res = await app.request(`/api/form-sessions/${sessionId}/uploads`, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    return { status: res.status, data: (await res.json()) as { id: string; error?: string } };
  };
  const fill = async (c = s(), id = form.id) => (await c.get<FormFillState>(`/api/forms/${id}/fill`)).data;
  const base = { veranstaltung: 'Sommerfest', datum: '2030-07-01', name: 'Sam Sender', email: 'sam@example.org' };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga Owner' });
    editor = await createUser('editor@example.com', { name: 'Eddi Editor' });
    sender = await createUser('sender@example.com', { name: 'Sam Sender' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    boardId = (await o().post<{ id: string }>('/api/boards', { title: 'Veranstaltungen' })).data.id;
    await o().post(`/api/boards/${boardId}/members`, { email: 'editor@example.com', role: 'editor' });
    for (const t of ['Eingang', 'Eingang Druck', 'Eingang Technik']) await o().post(`/api/boards/${boardId}/columns`, { title: t });
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
  });

  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;

  it('Anlegen aus Vorlage legt angekündigte Labels und Felder an; nur Besitzer verwalten', async () => {
    const r = await o().post<FormSummary>(`/api/boards/${boardId}/forms`, { title: 'Veranstaltungsbedarf', template: 'veranstaltung', columnId: col('Eingang') });
    expect(r.status).toBe(201);
    expect(r.data.status).toBe('draft');
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.labels.map((l) => l.name)).toEqual(expect.arrayContaining(['Druck', 'Technik']));
    expect(snap.fields.find((f) => f.name === 'Gesamtbetrag')?.type).toBe('currency');
    form = (await o().get<FormDetail>(`/api/forms/${r.data.id}`)).data;
    expect(form.draft.mapping.columnId).toBe(col('Eingang'));
    // Bearbeiter sehen die Liste, verwalten aber nicht
    const list = await client(app, editor.cookie).get<{ canManage: boolean; forms: FormSummary[] }>(`/api/boards/${boardId}/forms`);
    expect(list.data.canManage).toBe(false);
    expect((await client(app, editor.cookie).get(`/api/forms/${form.id}`)).status).toBe(403);
    expect((await client(app, editor.cookie).post(`/api/boards/${boardId}/forms`, { title: 'X', columnId: col('Eingang') })).status).toBe(403);
    expect((await client(app, fremd.cookie).get(`/api/forms/${form.id}`)).status).toBe(404);
  });

  it('Veröffentlichen prüft Zugang, Zuordnung und Testfälle', async () => {
    let r = await o().post<{ details?: { issues: { message: string }[] } }>(`/api/forms/${form.id}/publish`, { revision: form.draftRevision });
    expect(r.status).toBe(422);
    expect(r.data.details!.issues.map((i) => i.message).join(' ')).toMatch(/Zugang/);
    // Pilot (Z03): Druck → Eingang Druck mit Label und zuständiger Person, Technik → Eingang Technik
    const def = structuredClone(form.draft);
    def.routes[0] = { ...def.routes[0]!, columnId: col('Eingang Druck'), assignees: { mode: 'replace', ids: [editor.id] } };
    def.routes[1] = { ...def.routes[1]!, columnId: col('Eingang Technik') };
    def.tests.push({
      id: 't2',
      name: 'Druck',
      answers: { ...base, bedarf: 'druck', format: 'a4', auflage: 100 },
    });
    let save = await o().put<{ revision: number }>(`/api/forms/${form.id}/draft`, { definition: def, revision: form.draftRevision });
    expect(save.status).toBe(200);
    // Veralteter Stand → Konflikt
    expect((await o().put(`/api/forms/${form.id}/draft`, { definition: def, revision: form.draftRevision })).status).toBe(409);
    await o().put(`/api/forms/${form.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [sender.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null });
    r = await o().post(`/api/forms/${form.id}/publish`, { revision: save.data.revision });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    expect(form.status).toBe('active');
    expect(form.activeVersion).toBe(1);
    expect(form.hasDraftChanges).toBe(false);
    void save;
  });

  it('Zugang: nur freigegebene Personen; öffentliche Darstellung ohne Zuordnung', async () => {
    expect((await client(app, fremd.cookie).get(`/api/forms/${form.id}/fill`)).status).toBe(403);
    expect((await client(app, editor.cookie).get(`/api/forms/${form.id}/fill`)).status).toBe(403);
    const st = await fill();
    expect(st.closed).toBeNull();
    expect(st.definition!.pages.length).toBe(5);
    expect(JSON.stringify(st.definition)).not.toContain('mapping');
    expect(JSON.stringify(st.definition)).not.toContain(editor.id);
    expect(JSON.stringify(st.definition)).not.toContain(col('Eingang Druck'));
  });

  it('Simulation zeigt Zielspalte, Regel und Herkunft', async () => {
    const r = await o().post<{ card: { column: string; route: string; labels: string[]; assignees: string[]; origins: Record<string, string> } }>(`/api/forms/${form.id}/simulate`, {
      definition: form.draft,
      answers: { ...base, bedarf: 'druck', format: 'a4', auflage: 100 },
    });
    expect(r.data.card).toMatchObject({ column: 'Eingang Druck', route: 'Druck', labels: ['Druck'], assignees: ['Eddi Editor'] });
    expect(r.data.card.origins.column).toBe('Regel „Druck“');
  });

  it('Einsendung Druck: Pflichtdatei, Zuordnung, Anhang und Titelbild; manipulierte Antworten wirkungslos (A02, Z03)', async () => {
    const st = await fill();
    const sid = st.session!.id;
    // Ohne Motivdatei: Pflicht
    let r = await s().post<{ details?: { issues: { key: string }[] } }>(`/api/form-sessions/${sid}/submit`, { answers: { ...base, bedarf: 'druck', format: 'a4', auflage: 100 }, attempt: 'versuch-0001' });
    expect(r.status).toBe(422);
    expect(r.data.details!.issues.map((i) => i.key)).toEqual(['motiv']);
    // Falscher Typ und fremde Frage
    expect((await upload(sender.cookie, sid, 'motiv', Buffer.from('MZ\x90\x00'), 'x.exe', 'application/octet-stream')).status).toBe(415);
    expect((await upload(sender.cookie, sid, 'gibtsnicht', PNG)).status).toBe(400);
    expect((await upload(fremd.cookie, sid, 'motiv', PNG)).status).toBe(404);
    const up = await upload(sender.cookie, sid, 'motiv', PNG);
    expect(up.status).toBe(201);
    // Verborgene Antworten (Technik-Positionen, Sonstiges) werden nicht übernommen
    r = await s().post<FormSubmitResult>(`/api/form-sessions/${sid}/submit`, {
      answers: { ...base, bedarf: 'druck', format: 'a4', auflage: 100, motiv: [up.data.id], sonstiges: 'GEHEIM', positionen: [{ _id: 'x1', bez: 'Beamer', menge: 1 }] },
      attempt: 'versuch-0001',
    });
    expect(r.status).toBe(201);
    const res = r.data as unknown as FormSubmitResult;
    expect(res.number).toBe('E-0001');
    expect(res.canOpenCard).toBe(false);
    expect(res.cardId).toBe('');
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
    const card = snap.cards.find((c) => c.title === 'Sommerfest · Bedarf')!;
    expect(card.columnId).toBe(col('Eingang Druck'));
    expect(card.labelIds).toEqual([snap.labels.find((l) => l.name === 'Druck')!.id]);
    expect(card.assigneeIds).toEqual([editor.id]);
    const detail = (await o().get<{ description: string; attachments: { id: string }[]; cover: unknown; createdBy: string; formOrigin: { number: string; formTitle: string } }>(`/api/cards/${card.id}`)).data;
    expect(detail.description).not.toContain('GEHEIM');
    expect(detail.description).not.toContain('Beamer');
    expect(detail.description).toContain('Auflage:</strong> 100 Stück');
    expect(detail.attachments.map((a) => a.id)).toEqual([up.data.id]);
    expect(detail.createdBy).toBe(sender.id);
    expect(detail.formOrigin).toMatchObject({ number: 'E-0001', formTitle: 'Veranstaltungsbedarf' });
    // Originaleinsendung über Kartenrechte
    const sub = await o().get<{ answers: Record<string, unknown>; route: string; version: number }>(`/api/cards/${card.id}/submission`);
    expect(sub.data).toMatchObject({ route: 'Druck', version: 1 });
    expect(sub.data.answers.sonstiges).toBeUndefined();
    expect((await client(app, fremd.cookie).get(`/api/cards/${card.id}/submission`)).status).toBe(404);
    // Verlauf
    const act = await o().get<unknown>(`/api/cards/${card.id}/activity`);
    expect(JSON.stringify(act.data)).toContain('Veranstaltungsbedarf');
  });

  it('Doppelklick, Wiederholung und gleichzeitige Abgaben ergeben genau eine Karte (A06)', async () => {
    const st = await fill();
    const sid = st.session!.id;
    const answers = { ...base, veranstaltung: 'Herbstfest', bedarf: 'sonst', sonstiges: 'Bänke' };
    const [a, b] = await Promise.all([
      s().post<FormSubmitResult>(`/api/form-sessions/${sid}/submit`, { answers, attempt: 'versuch-aaaa' }),
      s().post<FormSubmitResult>(`/api/form-sessions/${sid}/submit`, { answers, attempt: 'versuch-aaaa' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 201]);
    expect(a.data.number).toBe(b.data.number);
    // Anderer Inhalt mit derselben Sitzung → Konflikt
    expect((await s().post(`/api/form-sessions/${sid}/submit`, { answers: { ...answers, sonstiges: 'Anders' }, attempt: 'versuch-aaaa' })).status).toBe(409);
    expect((await s().post(`/api/form-sessions/${sid}/submit`, { answers, attempt: 'versuch-bbbb' })).status).toBe(409);
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.cards.filter((c) => c.title === 'Herbstfest · Bedarf')).toHaveLength(1);
    expect(snap.cards.find((c) => c.title === 'Herbstfest · Bedarf')!.columnId).toBe(col('Eingang'));
  });

  it('Technik: Positionen und Gesamtsumme im Boardfeld', async () => {
    const st = await fill();
    const r = await s().post<FormSubmitResult>(`/api/form-sessions/${st.session!.id}/submit`, {
      answers: {
        ...base,
        veranstaltung: 'Tagung',
        bedarf: 'technik',
        positionen: [
          { _id: 'a', bez: 'Beamer', menge: 2, preis: 19.99 },
          { _id: 'b', bez: 'Mikro', menge: 3, preis: 0.1 },
        ],
      },
      attempt: 'versuch-tech1',
    });
    expect(r.status).toBe(201);
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
    const card = snap.cards.find((c) => c.title === 'Tagung · Bedarf')!;
    expect(card.columnId).toBe(col('Eingang Technik'));
    expect(card.custom[snap.fields.find((f) => f.name === 'Gesamtbetrag')!.id]).toBe(40.28);
  });

  it('Entwurf speichern entfernt verborgene Antworten; unbekannte Fragen werden abgelehnt', async () => {
    const st = await fill();
    const sid = st.session!.id;
    let r = await s().put<{ revision: number; removed: string[] }>(`/api/form-sessions/${sid}`, { answers: { bedarf: 'sonst', auflage: 5 }, revision: st.session!.revision });
    expect(r.data.removed).toContain('auflage');
    expect((await fill()).session!.answers.auflage).toBeUndefined();
    expect((await s().put(`/api/form-sessions/${sid}`, { answers: { boardId: 'x' }, revision: r.data.revision })).status).toBe(400);
    // Paralleles Fenster mit altem Stand
    expect((await s().put(`/api/form-sessions/${sid}`, { answers: {}, revision: 0 })).status).toBe(409);
    r = await s().put(`/api/form-sessions/${sid}`, { answers: {}, revision: r.data.revision });
    expect(r.status).toBe(200);
  });

  it('Versionen: begonnene Sitzung bleibt bei ihrer Version; Zurückziehen stoppt sie (A09)', async () => {
    const old = await fill();
    const def = structuredClone(form.draft);
    def.intro = 'Neue Fassung';
    const save = await o().put<{ revision: number }>(`/api/forms/${form.id}/draft`, { definition: def, revision: (await o().get<FormDetail>(`/api/forms/${form.id}`)).data.draftRevision });
    expect((await o().post(`/api/forms/${form.id}/publish`, { revision: save.data.revision })).status).toBe(200);
    const again = await fill();
    expect(again.session!.id).toBe(old.session!.id);
    expect(again.newerVersion).toBe(true);
    expect(again.definition!.intro).not.toBe('Neue Fassung');
    form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    const v1 = form.versions.find((v) => v.number === 1)!;
    expect((await o().post(`/api/forms/${form.id}/versions/${v1.id}/withdraw`)).status).toBe(204);
    const r = await s().post(`/api/form-sessions/${old.session!.id}/submit`, { answers: { ...base, bedarf: 'sonst', sonstiges: 'x' }, attempt: 'versuch-alt1' });
    expect(r.status).toBe(409);
    const fresh = await fill();
    expect(fresh.withdrawn).toBe(true);
    expect(fresh.session!.id).not.toBe(old.session!.id);
    expect(fresh.definition!.intro).toBe('Neue Fassung');
  });

  it('Pausieren und Kontingent gelten auch für begonnene Sitzungen (A08, A13)', async () => {
    const st = await fill();
    await o().post(`/api/forms/${form.id}/pause`);
    expect((await fill()).closed).toMatch(/keine Einsendungen/);
    expect((await s().post(`/api/form-sessions/${st.session!.id}/submit`, { answers: { ...base, bedarf: 'sonst', sonstiges: 'x' }, attempt: 'versuch-p1' })).status).toBe(409);
    await o().post(`/api/forms/${form.id}/resume`);
    // Kontingent: genau eine weitere Einsendung zulässig, gleichzeitig abgeschickt
    const count = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data.submissionCount;
    await o().put(`/api/forms/${form.id}/settings`, { access: form.access, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: count + 1 });
    const s1 = (await fill()).session!.id;
    const other = client(app, owner.cookie);
    await other.put(`/api/forms/${form.id}/settings`, { access: { ...form.access, userIds: [sender.id, owner.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: count + 1 });
    const s2 = (await fill(other)).session!.id;
    const [a, b] = await Promise.all([
      s().post(`/api/form-sessions/${s1}/submit`, { answers: { ...base, bedarf: 'sonst', sonstiges: 'eins' }, attempt: 'versuch-q1' }),
      other.post(`/api/form-sessions/${s2}/submit`, { answers: { ...base, bedarf: 'sonst', sonstiges: 'zwei' }, attempt: 'versuch-q2' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 410]);
    await o().put(`/api/forms/${form.id}/settings`, { access: form.access, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null });
  });

  it('Zuständige ohne Zugriff: Karte unzugewiesen mit Hinweis; gelöschtes Ziel blockiert (A10)', async () => {
    await o().del(`/api/boards/${boardId}/members/${editor.id}`);
    let st = await fill();
    const up = await upload(sender.cookie, st.session!.id, 'motiv', PNG);
    let r = await s().post(`/api/form-sessions/${st.session!.id}/submit`, { answers: { ...base, veranstaltung: 'Ohne', bedarf: 'druck', format: 'a3', auflage: 1, motiv: [up.data.id] }, attempt: 'versuch-z1' });
    expect(r.status).toBe(201);
    snap = (await o().get<Snap>(`/api/boards/${boardId}`)).data;
    const card = snap.cards.find((c) => c.title === 'Ohne · Bedarf')!;
    expect(card.assigneeIds).toEqual([]);
    expect(JSON.stringify((await o().get(`/api/cards/${card.id}/activity`)).data)).toContain('keinen Zugriff');
    // Label „Druck“ löschen → Annahme blockiert, Formular reparaturbedürftig, Entwurf bleibt
    // Begonnene Sitzung vor dem Löschen
    st = await fill();
    const up2 = await upload(sender.cookie, st.session!.id, 'motiv', PNG);
    const druck = snap.labels.find((l) => l.name === 'Druck')!.id;
    expect((await o().del(`/api/labels/${druck}`)).status).toBe(409);
    expect((await o().del(`/api/labels/${druck}?formulare=bestaetigt`)).status).toBeLessThan(300);
    r = await s().post(`/api/form-sessions/${st.session!.id}/submit`, { answers: { ...base, veranstaltung: 'Kaputt', bedarf: 'druck', format: 'a3', auflage: 1, motiv: [up2.data.id] }, attempt: 'versuch-z2' });
    expect(r.status).toBe(409);
    await new Promise((x) => setTimeout(x, 100));
    const d = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    expect(d.repairIssues.length).toBeGreaterThan(0);
    expect((await fill()).closed).toMatch(/überarbeitet/);
    expect((await o().get<Snap>(`/api/boards/${boardId}`)).data.cards.some((c) => c.title === 'Kaputt · Bedarf')).toBe(false);
  });

  it('Archiviertes Board pausiert Formulare', async () => {
    const b = (await o().post<{ id: string }>('/api/boards', { title: 'Kurz' })).data.id;
    const cols = (await o().get<Snap>(`/api/boards/${b}`)).data.columns;
    const f = (await o().post<FormSummary>(`/api/boards/${b}/forms`, { title: 'Anfrage', template: 'anfrage', columnId: cols[0]!.id })).data;
    const d = (await o().get<FormDetail>(`/api/forms/${f.id}`)).data;
    await o().put(`/api/forms/${f.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [sender.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null });
    expect((await o().post(`/api/forms/${f.id}/publish`, { revision: d.draftRevision })).status).toBe(200);
    await o().del(`/api/boards/${b}`);
    const after = (await o().get<FormDetail>(`/api/forms/${f.id}`)).data;
    expect(after).toMatchObject({ status: 'paused', pauseReason: 'board_archived' });
  });
});
