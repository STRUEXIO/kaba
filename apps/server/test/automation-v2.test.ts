import { beforeAll, expect, it } from 'vitest';
import type { Automation } from '@kaba/shared';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = {
  columns: { id: string; title: string }[];
  labels: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string; completedAt: string | null; assigneeIds: string[]; labelIds: string[]; priority: number; custom: Record<string, unknown> }[];
};

/** Paket A (0.59): Ereignisse aus allen Schreibwegen, Gruppen, typisierte Felder, Dateien, Vertrag */
dbDescribe('Automationen 2 (0.59): Ereignisse, Gruppen, Felder, Dateien', () => {
  let app: App;
  let o: ReturnType<typeof client>;
  let cookie: string;
  let ownerId: string;
  let boardId: string;
  let snap: Snap;
  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;
  const lab = (n: string) => snap.labels.find((l) => l.name === n)!.id;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const card = async (id: string) => (await refresh(), snap.cards.find((c) => c.id === id)!);
  const newCard = async (title: string, column = 'Eingang') => (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col(column), title })).data.id;
  const rule = async (body: Record<string, unknown>) => {
    const r = await o.post<Automation & { error?: string }>(`/api/boards/${boardId}/automations`, { schemaVersion: 2, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };
  const off = async (id: string) => o.patch(`/api/automations/${id}`, { enabled: false });
  const upload = async (cardId: string, name: string, type: string, path = 'attachments') => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(Buffer.from(type === 'application/pdf' ? '%PDF-1.4\n%%EOF' : 'x'))], name, { type }));
    const r = await app.request(`/api/cards/${cardId}/${path}`, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    ownerId = owner.id;
    cookie = owner.cookie;
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Regeln', templateId: 'builtin:empty' })).data.id;
    await refresh();
    // Spalten benennen: Eingang, In Arbeit, Prüfung, Erledigt
    const names = ['Eingang', 'In Arbeit', 'Prüfung'];
    for (const [i, c] of snap.columns.entries()) if (names[i]) await o.patch(`/api/columns/${c.id}`, { title: names[i] });
    while ((await refresh()).columns.length < 4) await o.post(`/api/boards/${boardId}/columns`, { title: 'Erledigt' });
    for (const n of ['Dringend', 'Prüfbereit', 'Budget']) await o.post(`/api/boards/${boardId}/labels`, { name: n, color: 'red' });
    await refresh();
  });

  it('Board ohne Labels: Bedingungen zu Spalte und Priorität, Gruppen alle/mindestens eine', async () => {
    const empty = (await o.post<{ id: string }>('/api/boards', { title: 'Ohne Labels', templateId: 'builtin:empty' })).data.id;
    const s = (await o.get<Snap>(`/api/boards/${empty}`)).data;
    const r = await o.post<Automation>(`/api/boards/${empty}/automations`, {
      schemaVersion: 2,
      name: 'Prio',
      trigger: { type: 'moved', columnId: s.columns[1]!.id },
      when: { op: 'any', items: [{ type: 'priority', op: 'gte', value: 3 }, { op: 'all', items: [{ type: 'done', value: false }, { type: 'assignees', mode: 'none' }] }] },
      actions: [{ type: 'setPriority', value: 4 }],
    });
    expect(r.status).toBe(201);
    expect(r.data.schemaVersion).toBe(2);
    expect(r.data.when.op).toBe('any');
    // Zwei Ebenen Untergruppen sind nicht erlaubt
    const deep = await o.post(`/api/boards/${empty}/automations`, {
      schemaVersion: 2,
      name: 'Tief',
      trigger: { type: 'completed' },
      when: { op: 'all', items: [{ op: 'all', items: [{ op: 'all', items: [] }] }] },
      actions: [{ type: 'reopen' }],
    });
    expect(deep.status).toBe(400);
  });

  it('Label hinzugefügt UND niemand zuständig → zuweisen + Priorität (Eilauftrag); gleich über alle Schreibwege', async () => {
    const a = await rule({
      name: 'Eilauftrag',
      trigger: { type: 'labelAdded', labelIds: [lab('Dringend')] },
      when: { op: 'all', items: [{ type: 'assignees', mode: 'none' }] },
      actions: [{ type: 'assign', userId: ownerId }, { type: 'setPriority', value: 4 }],
    });
    // 1. Label-Route (PATCH add)
    const c1 = await newCard('Über PATCH');
    await o.patch(`/api/cards/${c1}/labels`, { add: [lab('Dringend')], remove: [] });
    expect(await card(c1)).toMatchObject({ assigneeIds: [ownerId], priority: 4 });
    // erneutes Setzen desselben Labels: keine neue Ausführung
    await o.patch(`/api/cards/${c1}/labels`, { add: [lab('Dringend')], remove: [] });
    // 2. Ganze Liste (PUT)
    const c2 = await newCard('Über PUT');
    await o.put(`/api/cards/${c2}/labels`, { ids: [lab('Dringend')] });
    expect((await card(c2)).priority).toBe(4);
    // 3. Andere Regel setzt das Label (Folgeereignis)
    const b = await rule({
      name: 'Prüfung markiert dringend',
      trigger: { type: 'moved', columnId: col('Prüfung') },
      when: { op: 'all', items: [] },
      actions: [{ type: 'labels', add: [lab('Dringend')], remove: [] }],
    });
    const c3 = await newCard('Über Regel');
    await o.post(`/api/cards/${c3}/move`, { columnId: col('Prüfung'), beforeId: null, afterId: null });
    expect(await card(c3)).toMatchObject({ assigneeIds: [ownerId], priority: 4 });
    // Wiederholte Operation (Offline-Replay mit gleicher opId) ändert nichts doppelt
    const runs = (await db.select().from(schema.automationRun).where(eq(schema.automationRun.automationId, a.id))).length;
    expect(runs).toBe(3);
    await off(a.id);
    await off(b.id);
  });

  it('Label entfernt, Spalte verlassen, wieder geöffnet', async () => {
    const r1 = await rule({ name: 'Ohne Dringend', trigger: { type: 'labelRemoved', labelIds: [] }, when: { op: 'all', items: [] }, actions: [{ type: 'setPriority', value: 1 }] });
    const r2 = await rule({ name: 'Raus aus Prüfung', trigger: { type: 'left', columnId: col('Prüfung') }, when: { op: 'all', items: [] }, actions: [{ type: 'labels', add: [lab('Budget')], remove: [] }] });
    const r3 = await rule({ name: 'Wieder offen', trigger: { type: 'reopened' }, when: { op: 'all', items: [] }, actions: [{ type: 'move', columnId: col('In Arbeit'), placement: 'top' }] });
    const c = await newCard('Wechsel', 'Prüfung');
    await o.patch(`/api/cards/${c}/labels`, { add: [lab('Dringend')], remove: [] });
    await o.patch(`/api/cards/${c}/labels`, { add: [], remove: [lab('Dringend')] });
    expect((await card(c)).priority).toBe(1);
    await o.post(`/api/cards/${c}/move`, { columnId: col('Erledigt'), beforeId: null, afterId: null });
    expect((await card(c)).labelIds).toContain(lab('Budget'));
    const v = (await card(c)) as unknown as { version: number };
    await o.patch(`/api/cards/${c}`, { completed: true, expectedVersion: v.version });
    const v2 = (await card(c)) as unknown as { version: number };
    await o.patch(`/api/cards/${c}`, { completed: false, expectedVersion: v2.version });
    expect((await card(c)).columnId).toBe(col('In Arbeit'));
    for (const r of [r1, r2, r3]) await off(r.id);
  });

  it('Eigene Felder: Wechsel „von A nach B“, typisierte Bedingungen, Feld setzen, Auswahlwerte; gleicher Wert löst nicht aus', async () => {
    const opt = (id: string, label: string) => ({ id, label, color: 'gray' });
    const status = (await o.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Freigabe', type: 'select', options: [opt('o', 'Offen'), opt('g', 'Genehmigt')] })).data.id;
    const betrag = (await o.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Betrag', type: 'currency' })).data.id;
    const tags = (await o.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Bereiche', type: 'multiselect', options: [opt('a', 'Druck'), opt('b', 'Web')] })).data.id;
    const notiz = (await o.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Notiz', type: 'text' })).data.id;
    const r = await rule({
      name: 'Freigabe',
      trigger: { type: 'fieldChanged', fieldId: status, from: { op: 'anyOf', optionIds: ['o'] }, to: { op: 'anyOf', optionIds: ['g'] } },
      when: { op: 'all', items: [{ type: 'field', fieldId: betrag, test: { op: 'gte', value: 100 } }] },
      actions: [
        { type: 'move', columnId: col('Erledigt'), placement: 'top' },
        { type: 'setField', fieldId: notiz, value: 'freigegeben' },
        { type: 'fieldOptions', fieldId: tags, add: ['b'], remove: [] },
      ],
    });
    const c = await newCard('Antrag');
    const set = (fieldId: string, value: unknown) => o.put(`/api/cards/${c}/fields`, { fieldId, value });
    await set(betrag, 50);
    await set(status, 'o');
    await set(status, 'g');
    expect((await card(c)).columnId).toBe(col('Eingang')); // Betrag < 100
    await set(status, 'o');
    await set(betrag, 150);
    await set(status, 'g');
    const after = await card(c);
    expect(after.columnId).toBe(col('Erledigt'));
    expect(after.custom[notiz]).toBe('freigegeben');
    expect(after.custom[tags]).toEqual(['b']);
    // Gleicher Wert erneut gespeichert → kein Auslöser
    const before = (await db.select().from(schema.automationRun).where(eq(schema.automationRun.automationId, r.id))).length;
    await set(status, 'g');
    expect((await db.select().from(schema.automationRun).where(eq(schema.automationRun.automationId, r.id))).length).toBe(before);
    // Fehlend ist nicht 0
    const zero = await rule({ name: 'Null', trigger: { type: 'fieldChanged', fieldId: notiz }, when: { op: 'all', items: [{ type: 'field', fieldId: betrag, test: { op: 'lte', value: 0 } }] }, actions: [{ type: 'setPriority', value: 2 }] });
    const c2 = await newCard('Ohne Betrag');
    await o.put(`/api/cards/${c2}/fields`, { fieldId: notiz, value: 'x' });
    expect((await card(c2)).priority).toBe(0);
    // Ungültiger Feldwert wird beim Speichern abgewiesen
    expect((await o.post(`/api/boards/${boardId}/automations`, { schemaVersion: 2, name: 'x', trigger: { type: 'completed' }, when: { op: 'all', items: [] }, actions: [{ type: 'setField', fieldId: betrag, value: 'abc' }] })).status).toBe(400);
    // Feld löschen → Regel muss repariert werden, läuft nicht still weiter
    await o.del(`/api/fields/${betrag}?formulare=bestaetigt`);
    const list = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations;
    expect(list.find((x) => x.id === r.id)!.problems[0]).toContain('Feld');
    await set(status, 'o');
    await set(status, 'g');
    const [last] = (await db.select().from(schema.automationRun).where(eq(schema.automationRun.automationId, r.id))).slice(-1);
    expect(last).toMatchObject({ ok: false, event: 'fieldChanged' });
    expect(last!.message).toContain('repariert');
    await off(r.id);
    await off(zero.id);
  });

  it('Dateien: verfügbar/entfernt, PDF-Bedingung, Kommentarentwürfe zählen nicht, Kommentardateien nur mit Option', async () => {
    const r = await rule({
      name: 'Prüfbereit',
      trigger: { type: 'fileAdded', kind: 'pdf', includeComments: false },
      when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: [col('Prüfung')] }, { type: 'done', value: false }] },
      actions: [{ type: 'labels', add: [lab('Prüfbereit')], remove: [] }],
    });
    const gone = await rule({
      name: 'Datei weg',
      trigger: { type: 'fileRemoved', kind: 'pdf', includeComments: false },
      when: { op: 'all', items: [{ type: 'files', kind: 'pdf', includeComments: false, min: 0 }] },
      actions: [{ type: 'labels', add: [], remove: [lab('Prüfbereit')] }],
    });
    const c = await newCard('Bericht', 'Prüfung');
    await upload(c, 'bild.png', 'image/png');
    expect((await card(c)).labelIds).not.toContain(lab('Prüfbereit'));
    // Entwurf eines Kommentars: zählt nicht
    const draft = await upload(c, 'entwurf.pdf', 'application/pdf', 'comment-files');
    expect((await card(c)).labelIds).not.toContain(lab('Prüfbereit'));
    // Veröffentlicht im Kommentar: zählt nur mit Option → hier nicht
    await o.post(`/api/cards/${c}/comments`, { body: 'Siehe Anhang', attachmentIds: [draft.id] });
    expect((await card(c)).labelIds).not.toContain(lab('Prüfbereit'));
    const pdf = await upload(c, 'bericht.pdf', 'application/pdf');
    expect((await card(c)).labelIds).toContain(lab('Prüfbereit'));
    await o.del(`/api/attachments/${pdf.id}`);
    expect((await card(c)).labelIds).not.toContain(lab('Prüfbereit'));
    // Mit Option „auch aus Kommentaren“
    await o.patch(`/api/automations/${r.id}`, { schemaVersion: 2, trigger: { type: 'fileAdded', kind: 'pdf', includeComments: true } });
    const d2 = await upload(c, 'zweiter.pdf', 'application/pdf', 'comment-files');
    await o.post(`/api/cards/${c}/comments`, { body: 'Noch einer', attachmentIds: [d2.id] });
    expect((await card(c)).labelIds).toContain(lab('Prüfbereit'));
    await off(r.id);
    await off(gone.id);
  });

  it('Keine Endlosschleife: A fügt Label hinzu, B entfernt es wieder', async () => {
    const a = await rule({ name: 'A', trigger: { type: 'labelAdded', labelIds: [lab('Budget')] }, when: { op: 'all', items: [] }, actions: [{ type: 'labels', add: [lab('Dringend')], remove: [] }] });
    const b = await rule({ name: 'B', trigger: { type: 'labelAdded', labelIds: [lab('Dringend')] }, when: { op: 'all', items: [] }, actions: [{ type: 'labels', add: [], remove: [lab('Budget')] }] });
    const c2 = await rule({ name: 'C', trigger: { type: 'labelRemoved', labelIds: [lab('Budget')] }, when: { op: 'all', items: [] }, actions: [{ type: 'labels', add: [lab('Budget')], remove: [] }] });
    const c = await newCard('Schleife');
    const r = await o.patch(`/api/cards/${c}/labels`, { add: [lab('Budget')], remove: [] });
    expect(r.status).toBe(200);
    const runs = await db.select().from(schema.automationRun).where(eq(schema.automationRun.cardId, c));
    expect(runs.length).toBeLessThanOrEqual(6);
    for (const x of [a, b, c2]) await off(x.id);
  });

  it('Vertrag: Revision schützt vor Überschreiben; ältere Clients können Regelversion 2 nicht beschädigen; Vorschau schreibt nichts', async () => {
    const r = await rule({ name: 'Rev', trigger: { type: 'completed' }, when: { op: 'any', items: [{ type: 'blocked', value: true }, { type: 'priority', op: 'eq', value: 4 }] }, actions: [{ type: 'notify', text: 'Fertig' }] });
    expect(r.revision).toBe(1);
    const ok = await o.patch<Automation>(`/api/automations/${r.id}`, { schemaVersion: 2, name: 'Rev 2', expectedRevision: 1 });
    expect(ok.data.revision).toBe(2);
    expect((await o.patch(`/api/automations/${r.id}`, { schemaVersion: 2, name: 'Alt', expectedRevision: 1 })).status).toBe(409);
    // Alter Client (ohne schemaVersion) ändert Bedingungen → 409; nur ein-/ausschalten geht
    expect((await o.patch(`/api/automations/${r.id}`, { conditions: [] })).status).toBe(409);
    expect((await o.patch(`/api/automations/${r.id}`, { enabled: false })).status).toBe(200);
    const after = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations.find((x) => x.id === r.id)!;
    expect(after.when.items).toHaveLength(2);
    // Version-1-Regeln bleiben gültig und erscheinen als „alle“-Gruppe
    const v1 = await o.post<Automation>(`/api/boards/${boardId}/automations`, { name: 'Alt', trigger: { type: 'completed' }, conditions: [{ type: 'hasLabel', labelId: lab('Budget') }], actions: [{ type: 'reopen' }] });
    expect(v1.data).toMatchObject({ schemaVersion: 1, conditions: [{ type: 'hasLabel' }], when: { op: 'all', items: [{ type: 'hasLabel' }] } });
    await off(v1.data.id);
    // Vorschau
    const c = await newCard('Vorschau');
    const before = await card(c);
    const p = await o.post<{ conditionsMet: boolean; conditions: { text: string; ok: boolean }[]; actions: { text: string; changes: boolean | null }[]; recipients: string[] }>(
      `/api/boards/${boardId}/automations/preview`,
      {
        cardId: c,
        rule: {
          name: 'Test',
          schemaVersion: 2,
          trigger: { type: 'moved', columnId: col('Prüfung') },
          when: { op: 'all', items: [{ type: 'done', value: false }, { type: 'labels', mode: 'any', labelIds: [lab('Dringend')] }] },
          actions: [{ type: 'complete' }, { type: 'notify', text: 'Hallo' }],
        },
      },
    );
    expect(p.data.conditionsMet).toBe(false);
    expect(p.data.conditions.map((x) => x.ok)).toEqual([true, false]);
    expect(p.data.conditions[1]!.text).toContain('„Dringend“');
    expect(p.data.actions[0]).toMatchObject({ changes: true });
    expect(p.data.recipients).toEqual([]);
    const now = await card(c);
    expect(now).toEqual(before);
    expect(await db.select().from(schema.notification).where(eq(schema.notification.cardId, c))).toHaveLength(0);
  });

  it('Vorlage: Regel mit Gruppe, Feld und Labels wird beim Anlegen auf neue IDs abgebildet', async () => {
    const t = await o.post<{ id: string }>(`/api/boards/${boardId}/save-as-template`, { name: 'Mit Regeln', description: '', shared: false, includeCards: false });
    expect(t.status).toBe(201);
    const nb = (await o.post<{ id: string }>('/api/boards', { title: 'Kopie', templateId: t.data.id })).data.id;
    const list = (await o.get<{ automations: Automation[] }>(`/api/boards/${nb}/automations`)).data.automations;
    const freigabe = list.find((x) => x.name === 'Freigabe');
    // Diese Regel verweist auf ein gelöschtes Feld → in der Vorlage nicht auflösbar, aber die anderen kommen mit
    const pruef = list.find((x) => x.name === 'Prüfbereit')!;
    expect(pruef.problems).toEqual([]);
    expect(pruef.schemaVersion).toBe(2);
    const s = (await o.get<Snap>(`/api/boards/${nb}`)).data;
    const pruefCol = s.columns.find((c) => c.title === 'Prüfung')!.id;
    expect(JSON.stringify(pruef.when)).toContain(pruefCol);
    expect(freigabe?.problems.length ?? 1).toBeGreaterThan(0);
  });
});
