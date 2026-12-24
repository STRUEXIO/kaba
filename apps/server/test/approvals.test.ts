import { beforeAll, expect, it } from 'vitest';
import type { ApprovalValue, Automation, CustomField } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Card = { id: string; columnId: string; custom: Record<string, unknown> };

/** 0.80 Paket B: Feldtyp Freigabe – Rechte, Zweitfreigabe, Verfall, Regeln, Spaltenregel, Vorlage */
dbDescribe('Feldtyp Freigabe (0.80)', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let b: ReturnType<typeof client>;
  let ids: { o: string; m: string; a: string; b: string };
  let app: Awaited<ReturnType<typeof makeApp>>;
  const cookies = { m: '' };
  let board: string;
  let group: string;
  let cols: string[];
  let amount: string;
  let approval: string;
  const create = async (c: ReturnType<typeof client>, title: string) => (await c.post<Card>(`/api/boards/${board}/cards`, { columnId: cols[0], title })).data;
  const decide = (c: ReturnType<typeof client>, cardId: string, decision: string, reason?: string) =>
    c.post<Card & { error?: string }>(`/api/cards/${cardId}/approval`, { fieldId: approval, decision, ...(reason ? { reason } : {}) });
  const value = async (cardId: string) => ((await db.select({ c: schema.card.custom }).from(schema.card).where(eq(schema.card.id, cardId)))[0]!.c as Record<string, unknown>)[approval] as ApprovalValue | undefined;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const k1 = await createUser('k1@example.com', { name: 'Anna' });
    const k2 = await createUser('k2@example.com', { name: 'Bernd' });
    ids = { o: owner.id, m: member.id, a: k1.id, b: k2.id };
    cookies.m = member.cookie;
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    a = client(app, k1.cookie);
    b = client(app, k2.cookie);
    const teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Verein' })).data.id;
    for (const e of ['member@example.com', 'k1@example.com', 'k2@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
    group = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Vorstand' })).data.id;
    await o.put(`/api/groups/${group}/members`, { userIds: [ids.a, ids.b] });
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Rechnungseingang', teamId })).data.id;
    for (const e of ['member@example.com', 'k1@example.com', 'k2@example.com']) await o.post(`/api/boards/${board}/members`, { email: e, role: 'editor' });
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
    amount = (await o.post<{ id: string }>(`/api/boards/${board}/fields`, { name: 'Betrag', type: 'currency' })).data.id;
  });

  it('Freigabefelder legen nur Besitzer*innen an; Einstellungen werden geprüft', async () => {
    const cfg = { approvers: { users: [], groups: [group] }, notCreator: true, notAssignee: false, second: { fieldId: amount, above: 1000 }, resetFields: [], resetFiles: true };
    expect((await m.post(`/api/boards/${board}/fields`, { name: 'Freigabe', type: 'approval', config: { approval: cfg } })).status).toBe(403);
    const bad = await o.post<{ error: string }>(`/api/boards/${board}/fields`, { name: 'Freigabe', type: 'approval', config: { approval: { ...cfg, second: { fieldId: cols[0], above: 1 } } } });
    expect(bad.status).toBe(400);
    const r = await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Freigabe', type: 'approval', config: { approval: cfg } });
    expect(r.status).toBe(201);
    expect(r.data.config?.approval?.second?.above).toBe(1000);
    approval = r.data.id;
    // Bearbeitende dürfen die Freigabe-Einstellungen nicht ändern
    expect((await m.patch(`/api/fields/${approval}`, { config: { approval: { ...cfg, approvers: { users: [], groups: [] } } } })).status).toBe(403);
    // Direkt setzen geht nicht
    const c = await create(m, 'Test');
    const put = await o.put<{ error: string }>(`/api/cards/${c.id}/fields`, { fieldId: approval, value: { status: 'approved', need: 1, by: [] } });
    expect(put.status).toBe(400);
  });

  it('Wer darf: nicht die anlegende Person, nur die Gruppe; Ablehnen braucht Begründung', async () => {
    const c = await create(a, 'Rechnung Catering'); // Anna legt an
    expect((await decide(a, c.id, 'approve')).status).toBe(422); // eigene Karte
    expect((await decide(m, c.id, 'approve')).status).toBe(422); // nicht in der Gruppe
    expect((await decide(b, c.id, 'reject')).status).toBe(422); // ohne Begründung
    expect((await decide(b, c.id, 'reject', 'Falsche Anschrift')).status).toBe(200);
    expect((await value(c.id))!.status).toBe('rejected');
    // Nach Ablehnung neu freigeben: Runde beginnt neu
    const r = await decide(b, c.id, 'approve');
    expect(r.status).toBe(200);
    expect((await value(c.id))!).toMatchObject({ status: 'approved', need: 1, rejected: null });
    expect((await value(c.id))!.by.map((x) => x.userId)).toEqual([ids.b]);
    const log = await db.select().from(schema.cardActivity).where(and(eq(schema.cardActivity.cardId, c.id), eq(schema.cardActivity.type, 'field')));
    expect(log.map((l) => (l.data as { decision: string }).decision)).toEqual(['reject', 'approve']);
    expect(log.every((l) => l.actorId === ids.b)).toBe(true);
  });

  it('Ab dem Betrag zwei verschiedene Personen', async () => {
    const c = await create(m, 'Rechnung Bühne');
    await m.put(`/api/cards/${c.id}/fields`, { fieldId: amount, value: 2500 });
    expect((await decide(a, c.id, 'approve')).status).toBe(200);
    expect((await value(c.id))!).toMatchObject({ status: 'partial', need: 2 });
    expect((await decide(a, c.id, 'approve')).status).toBe(422); // dieselbe Person zweimal
    expect((await decide(b, c.id, 'approve')).status).toBe(200);
    expect((await value(c.id))!.status).toBe('approved');
    // Zurückziehen der eigenen Freigabe → wieder teilweise
    expect((await decide(a, c.id, 'withdraw')).status).toBe(200);
    expect((await value(c.id))!).toMatchObject({ status: 'partial' });
    expect((await decide(m, c.id, 'withdraw')).status).toBe(422);
  });

  it('Verfall: Betrag oder Dateien geändert → Entscheidung zurückgesetzt, mit Grund im Verlauf', async () => {
    const c = await create(m, 'Rechnung Licht');
    await m.put(`/api/cards/${c.id}/fields`, { fieldId: amount, value: 300 });
    await decide(a, c.id, 'approve');
    expect((await value(c.id))!.status).toBe('approved');
    // Andere Änderung (Titel): bleibt
    const v = (await m.get<{ version: number }>(`/api/cards/${c.id}`)).data.version;
    await m.patch(`/api/cards/${c.id}`, { title: 'Rechnung Licht und Ton', expectedVersion: v });
    expect((await value(c.id))!.status).toBe('approved');
    // Betrag geändert: verfallen
    await m.put(`/api/cards/${c.id}/fields`, { fieldId: amount, value: 350 });
    expect(await value(c.id)).toBeUndefined();
    const [exp] = await db
      .select()
      .from(schema.cardActivity)
      .where(and(eq(schema.cardActivity.cardId, c.id), eq(schema.cardActivity.type, 'field')))
      .orderBy(schema.cardActivity.id)
      .then((r) => r.filter((x) => (x.data as { decision?: string }).decision === 'expired'));
    expect(exp!.actorId).toBeNull();
    expect((exp!.data as { reason: string }).reason).toBe('„Betrag“ geändert wurde');
    // Datei angehängt: verfallen
    await decide(a, c.id, 'approve');
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('hallo')], { type: 'text/plain' }), 'rechnung.txt');
    const up = await app.request(`/api/cards/${c.id}/attachments`, { method: 'POST', body: fd, headers: { cookie: cookies.m, origin: 'http://localhost:3999' } });
    expect(up.status).toBeLessThan(300);
    expect(await value(c.id)).toBeUndefined();
  });

  it('Regeln: Auslöser „ist freigegeben“, Bedingung „hat freigegeben“, Spaltenregel mit Freigabe', async () => {
    const r = await o.post<Automation>(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'Freigegeben → weiter',
      trigger: { type: 'fieldChanged', fieldId: approval, to: { op: 'approved' } },
      when: { op: 'all', items: [] },
      actions: [{ type: 'move', columnId: cols[1], placement: 'bottom' }],
    });
    expect(r.status).toBe(201);
    // Setzen einer Freigabe per Regel ist nicht erlaubt (nur leeren)
    const bad = await o.post<{ error: string }>(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'x',
      trigger: { type: 'created', columnId: null },
      when: { op: 'all', items: [] },
      actions: [{ type: 'setField', fieldId: approval, value: 'x' }],
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    // Verbindlich: „Bezahlt“ nur, wenn freigegeben und nicht von einer freigebenden Person verbucht
    await o.patch(`/api/columns/${cols[2]}`, {
      entryGate: {
        when: {
          op: 'all',
          items: [
            { type: 'field', fieldId: approval, test: { op: 'approved' } },
            { type: 'actor', mode: 'isNot', who: { kind: 'approvedBy', fieldId: approval } },
          ],
        },
        ownerOverride: false,
      },
    });
    const c = await create(m, 'Rechnung Plakate');
    await decide(a, c.id, 'approve');
    expect((await db.select({ c: schema.card.columnId }).from(schema.card).where(eq(schema.card.id, c.id)))[0]!.c).toBe(cols[1]);
    expect((await a.post(`/api/cards/${c.id}/move`, { columnId: cols[2], beforeId: null, afterId: null })).status).toBe(422);
    expect((await m.post(`/api/cards/${c.id}/move`, { columnId: cols[2], beforeId: null, afterId: null })).status).toBe(200);
  });

  it('Zurücksetzen nur Besitzer*innen; Vorlage nimmt Einstellungen ohne Personen mit', async () => {
    const c = await create(m, 'Zurücksetzen');
    await decide(a, c.id, 'approve');
    expect((await decide(m, c.id, 'reset')).status).toBe(403);
    expect((await decide(o, c.id, 'reset')).status).toBe(200);
    expect(await value(c.id)).toBeUndefined();
    const file = await o.get<{ template: { fields: { name: string; config?: { approval: { approvers: { groups: string[] }; second: { fieldId: string } } } }[] } }>(`/api/boards/${board}/export`);
    const f = file.data.template.fields.find((x) => x.name === 'Freigabe')!;
    expect(f.config!.approval.approvers.groups).toEqual([]);
    expect(f.config!.approval.second.fieldId).toBe('field:0');
    const imp = await o.post<{ id: string }>('/api/import/kaba', { file: file.data, title: 'Kopie' });
    const copy = await o.get<{ fields: CustomField[] }>(`/api/boards/${imp.data.id}`);
    const cf = copy.data.fields.find((x) => x.type === 'approval')!;
    expect(cf.config!.approval!.second!.fieldId).toBe(copy.data.fields.find((x) => x.name === 'Betrag')!.id);
  });

  it('Gelöschtes Betragsfeld: Verweis in der Freigabe wird entfernt', async () => {
    await o.del(`/api/fields/${amount}`);
    const [f] = await db.select().from(schema.customField).where(eq(schema.customField.id, approval));
    expect(f!.config!.approval!.second).toBeNull();
  });
});
