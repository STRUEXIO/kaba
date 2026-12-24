import { beforeAll, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { FormDetail, FormFillState, FormSummary } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6300010000050001' + '0d0a2db40000000049454e44ae426082',
  'hex',
);

/** Korrekturen zum Prüfbericht 0.41 (F01–F05 und angrenzende Punkte) */
dbDescribe('Prüfbericht 0.41', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let sender: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let fieldId: string;
  let form: FormDetail;
  const o = () => client(app, owner.cookie);
  const s = () => client(app, sender.cookie);
  const fill = async () => (await s().get<FormFillState>(`/api/forms/${form.id}/fill`)).data;
  const answers = { veranstaltung: 'Fest', datum: '2030-07-01', bedarf: 'sonst', sonstiges: 'Tische', name: 'Sam', email: 'sam@example.org' };
  let n = 0;
  const seen = new Set<string>();
  const cardsNow = async () => (await o().get<{ cards: { id: string; custom: Record<string, unknown> }[] }>(`/api/boards/${boardId}`)).data.cards;
  /** Einsenden und die neu entstandene Karte liefern */
  const submit = async () => {
    for (const c of await cardsNow()) seen.add(c.id);
    const st = await fill();
    const r = await s().post<{ error?: string }>(`/api/form-sessions/${st.session!.id}/submit`, { answers, attempt: `versuch-${++n}-pruef` });
    const card = (await cardsNow()).find((c) => !seen.has(c.id));
    return { status: r.status, data: r.data, card };
  };
  const setOptions = (opts: { id: string; label: string }[], confirm = false) =>
    o().patch(`/api/fields/${fieldId}${confirm ? '?formulare=bestaetigt' : ''}`, { options: opts.map((x) => ({ ...x, color: 'gray' })) });

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    sender = await createUser('sender@example.com', { name: 'Sam' });
    boardId = (await o().post<{ id: string }>('/api/boards', { title: 'Eingang' })).data.id;
    const col = (await o().post<{ id: string }>(`/api/boards/${boardId}/columns`, { title: 'Neu' })).data.id;
    fieldId = (
      await o().post<{ id: string }>(`/api/boards/${boardId}/fields`, {
        name: 'Art',
        type: 'select',
        options: [
          { id: 'opt-d', label: 'Druck', color: 'gray' },
          { id: 'opt-t', label: 'Technik', color: 'gray' },
          { id: 'opt-s', label: 'Sonstiges', color: 'gray' },
        ],
      })
    ).data.id;
    const sum = (await o().post<FormSummary>(`/api/boards/${boardId}/forms`, { title: 'Bedarf', template: 'veranstaltung', columnId: col })).data;
    form = (await o().get<FormDetail>(`/api/forms/${sum.id}`)).data;
    // Alte Entwürfe: Zuordnung ohne Options-IDs
    const def = structuredClone(form.draft);
    def.mapping.fields.push({ fieldId, q: 'bedarf' });
    const save = await o().put<{ revision: number }>(`/api/forms/${form.id}/draft`, { definition: def, revision: form.draftRevision });
    await o().put(`/api/forms/${form.id}/settings`, { access: { allTeam: false, groupIds: [], userIds: [sender.id] }, opensAt: null, closesAt: null, closedMessage: null, maxSubmissions: null });
    const pub = await o().post(`/api/forms/${form.id}/publish`, { revision: save.data.revision });
    expect(pub.status, JSON.stringify(pub.data)).toBe(200);
    form = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
  });

  it('F01: Konflikt beim Entwurf liefert die aktuelle Revision für „Meine Eingaben speichern“', async () => {
    const st = await fill();
    const sid = st.session!.id;
    const r1 = await s().put<{ revision: number }>(`/api/form-sessions/${sid}`, { answers: { veranstaltung: 'A' }, revision: st.session!.revision });
    const r2 = await s().put<{ details?: { revision: number } }>(`/api/form-sessions/${sid}`, { answers: { veranstaltung: 'B' }, revision: st.session!.revision });
    expect(r2.status).toBe(409);
    expect(r2.data.details?.revision).toBe(r1.data.revision);
    const r3 = await s().put(`/api/form-sessions/${sid}`, { answers: { veranstaltung: 'B' }, revision: r2.data.details!.revision });
    expect(r3.status).toBe(200);
    expect((await fill()).session!.answers.veranstaltung).toBe('B');
    // Editor: gleiche Angabe beim Formularentwurf
    const d = await o().put<{ details?: { revision: number } }>(`/api/forms/${form.id}/draft`, { definition: form.draft, revision: 0 });
    expect(d.status).toBe(409);
    expect(d.data.details?.revision).toBe(form.draftRevision);
  });

  it('Uploadgrenzen gelten auch bei parallelen Uploads', async () => {
    const st = await fill();
    const sid = st.session!.id;
    const one = async () => {
      const fd = new FormData();
      fd.set('file', new File([PNG], 'motiv.png', { type: 'image/png' }));
      fd.set('key', 'motiv');
      const res = await app.request(`/api/form-sessions/${sid}/uploads`, { method: 'POST', body: fd, headers: { cookie: sender.cookie, origin: 'http://localhost:3999' } });
      return res.status;
    };
    const codes = await Promise.all(Array.from({ length: 6 }, one));
    // Frage „Motivdatei“ erlaubt höchstens 3 Dateien
    expect(codes.filter((c) => c === 200 || c === 201).length).toBe(3);
    const { db, schema } = await import('../src/db/index.js');
    expect((await db.select().from(schema.formUpload).where(eq(schema.formUpload.sessionId, sid))).length).toBe(3);
  });

  it('F03: Veröffentlichen schreibt Options-IDs fest; Umbenennen und Tauschen ändern die Zuordnung nicht', async () => {
    expect(form.draft.mapping.fields.find((f) => f.fieldId === fieldId)?.options).toEqual({ druck: 'opt-d', technik: 'opt-t', sonst: 'opt-s' });
    expect(form.hasDraftChanges).toBe(false);
    let r = await submit();
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.card?.custom[fieldId]).toBe('opt-s');
    // Umbenennen bei gleicher ID bleibt gültig – keine Rückfrage, kein Reparaturfall
    let p = await setOptions([
      { id: 'opt-d', label: 'Druck' },
      { id: 'opt-t', label: 'Technik' },
      { id: 'opt-s', label: 'Sonstiges / Diverses' },
    ]);
    expect(p.status).toBe(200);
    r = await submit();
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.card?.custom[fieldId]).toBe('opt-s');
    // Andere Option mit der alten Beschriftung: weiterhin dieselbe Ziel-ID
    p = await setOptions([
      { id: 'opt-d', label: 'Druck' },
      { id: 'opt-t', label: 'Sonstiges' },
      { id: 'opt-s', label: 'Technik' },
    ]);
    expect(p.status).toBe(200);
    r = await submit();
    expect(r.card?.custom[fieldId]).toBe('opt-s');
  });

  it('F03: gelöschte Zieloption blockiert verständlich statt einer falschen Karte', async () => {
    const opts = [
      { id: 'opt-d', label: 'Druck' },
      { id: 'opt-t', label: 'Sonstiges' },
    ];
    // Rückfrage, obwohl eine Option mit dem alten Namen „Sonstiges“ existiert
    expect((await setOptions(opts)).status).toBe(409);
    expect((await setOptions(opts, true)).status).toBe(200);
    // Formular nimmt nichts mehr an, bis die Zuordnung repariert ist – keine unbemerkt falsche Karte
    expect((await fill()).session).toBeNull();
    const detail = (await o().get<FormDetail>(`/api/forms/${form.id}`)).data;
    expect(detail.repairIssues.join(' ')).toMatch(/Art/);
    // Prüfung im Editor nennt die fehlende Zuordnung
    const check = await o().post<{ issues: { message: string }[] }>(`/api/forms/${form.id}/check`);
    expect(check.data.issues.map((i) => i.message).join(' ')).toMatch(/Sonstiges.*keine Option/);
  });

  it('F03: Übernahme für bestehende Formulare (nur eindeutige Treffer)', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { backfillOptionMaps } = await import('../src/forms.js');
    await setOptions([
      { id: 'opt-d', label: 'Druck' },
      { id: 'opt-x', label: 'Technik' },
      { id: 'opt-y', label: 'Technik' },
    ], true);
    const [v] = await db.select().from(schema.formVersion).where(eq(schema.formVersion.formId, form.id));
    const legacy = structuredClone(v!.definition);
    legacy.mapping.fields = legacy.mapping.fields.map((f) => (f.fieldId === fieldId ? { fieldId, q: 'bedarf' } : f));
    await db.update(schema.formVersion).set({ definition: legacy }).where(eq(schema.formVersion.id, v!.id));
    expect(await backfillOptionMaps()).toBeGreaterThan(0);
    const [after] = await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, v!.id));
    // Druck eindeutig, Technik mehrdeutig, Sonstiges fehlt → nur Druck wird übernommen
    expect(after!.definition.mapping.fields.find((f) => f.fieldId === fieldId)?.options).toEqual({ druck: 'opt-d' });
    expect(await backfillOptionMaps()).toBe(0);
  });

  it('F02: Quellen eines Dashboardberichts stammen aus demselben Datenstand – auch ohne Kartenliste', async () => {
    const { dashboardData } = await import('../src/dashboard.js');
    const used = new Set<string>();
    const filter = { boards: { mode: 'all' as const }, assignees: [], priority: [], due: [], days: 30 };
    const time = { id: 'w_time_quelle', type: 'time', size: 6, title: null, filter: {}, config: {} } as unknown as Parameters<typeof dashboardData>[2][number];
    const r = await dashboardData(owner.id, filter, [time], [], used);
    expect(r.results[0]!.status).toBe('ok');
    expect([...used]).toContain(boardId);
    // Rechteentzug danach: Prüfung vor Bereitstellung und beim Download erkennt genau diese Quelle
    const { sourcesProblem } = await import('../src/reports/jobs.js');
    const job = { userId: sender.id, sources: { boardIds: [...used], cardIds: [] } } as unknown as Parameters<typeof sourcesProblem>[0];
    expect(await sourcesProblem(job)).toMatch(/keinen Zugriff/);
  });

  it('F05: parallele pump-Aufrufe überschreiten die Arbeitergrenze nicht', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { config } = await import('../src/config.js');
    const { pump, runningJobs } = await import('../src/reports/jobs.js');
    const before = config.pdfWorkers;
    (config as { pdfWorkers: number }).pdfWorkers = 1;
    try {
      const params = { kind: 'card', cardId: '00000000-0000-4000-8000-000000000000', requestId: 'x' };
      const rows = await db
        .insert(schema.exportJob)
        .values([1, 2, 3].map((i) => ({ userId: owner.id, requestId: `pump-${i}`, kind: 'card' as const, title: 'X', params, sources: { boardIds: [], cardIds: [] }, timeZone: 'Europe/Berlin' })))
        .returning({ id: schema.exportJob.id });
      await Promise.all([pump(), pump(), pump()]);
      expect(runningJobs()).toBeLessThanOrEqual(1);
      const running = await db.select().from(schema.exportJob).where(eq(schema.exportJob.status, 'running'));
      expect(running.length).toBeLessThanOrEqual(1);
      // Alles läuft ab und gibt die Plätze frei
      for (let i = 0; i < 100 && runningJobs() > 0; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 100));
      expect(runningJobs()).toBe(0);
      const all = await db.select().from(schema.exportJob).where(inArray(schema.exportJob.id, rows.map((r) => r.id)));
      expect(all.every((j) => j.status === 'failed')).toBe(true);
    } finally {
      (config as { pdfWorkers: number }).pdfWorkers = before;
    }
  });

  it('Ein aktiver Export je Person auch bei gleichzeitigen Anfragen; Wiederholung liefert denselben Auftrag', async () => {
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.exportJob).set({ status: 'failed' }).where(eq(schema.exportJob.userId, owner.id));
    const cards = (await o().get<{ cards: { id: string }[] }>(`/api/boards/${boardId}`)).data.cards;
    const req = (i: number) => o().post<{ id: string }>('/api/exports', { kind: 'card', cardId: cards[0]!.id, requestId: `gleich-${i}-xyz`, branding: false, options: { checklist: true, dependencies: false, images: false, attachments: false, comments: false } });
    const res = await Promise.all([1, 2, 3, 4].map(req));
    expect(res.filter((r) => r.status === 202).length).toBe(1);
    expect(res.filter((r) => r.status === 409).length).toBe(3);
    const again = await req(res.findIndex((r) => r.status === 202) + 1);
    expect(again.status).toBeLessThan(300);
    expect(again.data.id).toBe(res.find((r) => r.status === 202)!.data.id);
  });
});
