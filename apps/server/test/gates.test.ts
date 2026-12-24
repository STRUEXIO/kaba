import { beforeAll, expect, it } from 'vitest';
import type { Automation, ColumnGate } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Card = { id: string; columnId: string };
type GateBody = { error: string; details: { gate: { side: string; columnTitle: string; unmet: string[]; canOverride: boolean } } };

/** 0.79 Paket A: Feldverlauf, Personenbedingungen, verbindliche Spaltenregeln (Vier-Augen-Prinzip) */
dbDescribe('Verbindliche Spaltenregeln und Personenbedingungen (0.79)', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let ids: { o: string; m: string; a: string };
  let board: string;
  let group: string;
  let cols: string[];
  let field: string;
  const yes = 'ja';
  const col = (i: number) => cols[i]!;
  const create = async (c: ReturnType<typeof client>, title: string, column = col(0)) => (await c.post<Card>(`/api/boards/${board}/cards`, { columnId: column, title })).data;
  const setField = (c: ReturnType<typeof client>, cardId: string, value: unknown) => c.put(`/api/cards/${cardId}/fields`, { fieldId: field, value });
  const move = (c: ReturnType<typeof client>, cardId: string, columnId: string, extra: Record<string, unknown> = {}) =>
    c.post<{ cards: Card[] } & GateBody>(`/api/cards/${cardId}/move`, { columnId, beforeId: null, afterId: null, ...extra });
  const columnOf = async (cardId: string) => (await db.select({ c: schema.card.columnId }).from(schema.card).where(eq(schema.card.id, cardId)))[0]!.c;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const approver = await createUser('kasse@example.com', { name: 'Anna' });
    ids = { o: owner.id, m: member.id, a: approver.id };
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    a = client(app, approver.cookie);
    const teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Verein' })).data.id;
    for (const e of ['member@example.com', 'kasse@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
    group = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Kasse' })).data.id;
    await o.put(`/api/groups/${group}/members`, { userIds: [ids.a] });
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Rechnungen', teamId })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'editor' });
    await o.post(`/api/boards/${board}/members`, { email: 'kasse@example.com', role: 'editor' });
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
    // Standardboard (Einfaches Kanban) hat seine Spalten – eine vierte für „Bezahlt“
    cols.push((await o.post<{ id: string }>(`/api/boards/${board}/columns`, { title: 'Bezahlt' })).data.id);
    field = (
      await o.post<{ id: string }>(`/api/boards/${board}/fields`, {
        name: 'Sachlich geprüft',
        type: 'select',
        options: [
          { id: yes, label: 'Ja', color: 'green' },
          { id: 'nein', label: 'Nein', color: 'red' },
        ],
      })
    ).data.id;
  });

  const fourEyes = (): ColumnGate => ({
    when: {
      op: 'all',
      items: [
        { type: 'field', fieldId: field, test: { op: 'anyOf', optionIds: [yes] } },
        { type: 'actor', mode: 'isNot', who: { kind: 'fieldSetBy', fieldId: field } },
        { type: 'actor', mode: 'isNot', who: { kind: 'creator' } },
      ],
    },
    ownerOverride: true,
  });

  it('Verbindliche Regeln ändern nur Besitzer*innen; Verweise werden geprüft', async () => {
    expect((await m.patch(`/api/columns/${col(2)}`, { entryGate: fourEyes() })).status).toBe(403);
    const bad = await o.patch(`/api/columns/${col(2)}`, { entryGate: { ...fourEyes(), when: { op: 'all', items: [{ type: 'actor', mode: 'is', who: { kind: 'movedTo', columnId: '00000000-0000-4000-8000-000000000000' } }] } } });
    expect(bad.status).toBe(400);
    const ok = await o.patch<{ entryGate: ColumnGate }>(`/api/columns/${col(2)}`, { entryGate: fourEyes() });
    expect(ok.status).toBe(200);
    expect(ok.data.entryGate.when.items).toHaveLength(3);
    // Hinweistext dürfen weiter alle Bearbeitenden ändern
    expect((await m.patch(`/api/columns/${col(2)}`, { entryRule: 'Rechnung sachlich geprüft' })).status).toBe(200);
  });

  it('Feldänderungen stehen mit Person im Verlauf', async () => {
    const c = await create(m, 'Rechnung Druckerei');
    await setField(m, c.id, yes);
    await setField(m, c.id, yes); // gleicher Wert: kein zweiter Eintrag
    const rows = await db.select().from(schema.cardActivity).where(and(eq(schema.cardActivity.cardId, c.id), eq(schema.cardActivity.type, 'field')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actorId).toBe(ids.m);
    expect(rows[0]!.data).toMatchObject({ fieldId: field, name: 'Sachlich geprüft', from: null, to: yes });
  });

  it('Vier Augen: wer anlegt oder prüft, darf nicht weitergeben – eine andere Person schon', async () => {
    const c = await create(m, 'Rechnung Catering');
    // Ohne Prüfung: blockiert, Grund nennt die offene Bedingung
    let r = await move(a, c.id, col(2));
    expect(r.status).toBe(422);
    expect(r.data.details.gate.side).toBe('entry');
    expect(r.data.details.gate.canOverride).toBe(false);
    expect(r.data.error).toContain('Sachlich geprüft');
    expect(await columnOf(c.id)).toBe(col(0));
    // Max legt an und prüft selbst → er darf nicht weitergeben
    await setField(m, c.id, yes);
    r = await move(m, c.id, col(2));
    expect(r.status).toBe(422);
    expect(r.data.details.gate.unmet.join(' ')).toContain('selbst gesetzt');
    // Anna (weder angelegt noch geprüft) darf
    r = await move(a, c.id, col(2));
    expect(r.status).toBe(200);
    expect(await columnOf(c.id)).toBe(col(2));
  });

  it('Anlegen direkt in der Spalte ist ebenfalls gesperrt', async () => {
    const r = await a.post<GateBody>(`/api/boards/${board}/cards`, { columnId: col(2), title: 'Direkt' });
    expect(r.status).toBe(422);
    expect(await db.select().from(schema.card).where(eq(schema.card.title, 'Direkt'))).toHaveLength(0);
  });

  it('Besitzerin übergeht mit Begründung – steht im Verlauf; ohne Begründung nicht', async () => {
    const c = await create(o, 'Eilige Rechnung');
    await setField(a, c.id, yes);
    let r = await move(o, c.id, col(2));
    expect(r.status).toBe(422);
    expect(r.data.details.gate.canOverride).toBe(true);
    // Andere können nicht übergehen
    const mc = await create(m, 'Andere');
    await setField(a, mc.id, yes);
    r = await move(m, mc.id, col(2), { override: { reason: 'Eilt sehr' } });
    expect(r.status).toBe(422);
    r = await move(o, c.id, col(2), { override: { reason: 'Mahnung droht, Vorstand informiert' } });
    expect(r.status).toBe(200);
    const [log] = await db.select().from(schema.cardActivity).where(and(eq(schema.cardActivity.cardId, c.id), eq(schema.cardActivity.type, 'gateOverride')));
    expect(log!.actorId).toBe(ids.o);
    expect(log!.data).toMatchObject({ reason: 'Mahnung droht, Vorstand informiert', side: 'entry' });
    // Ohne Erlaubnis zum Übergehen: auch die Besitzerin nicht
    await o.patch(`/api/columns/${col(2)}`, { entryGate: { ...fourEyes(), ownerOverride: false } });
    const c2 = await create(o, 'Zweite');
    await setField(a, c2.id, yes);
    r = await move(o, c2.id, col(2), { override: { reason: 'Bitte trotzdem' } });
    expect(r.status).toBe(422);
    expect(r.data.details.gate.canOverride).toBe(false);
    await o.patch(`/api/columns/${col(2)}`, { entryGate: fourEyes() });
  });

  it('Weitergeben (Ausgangsregel) mit Gruppe: nur die Kasse darf als bezahlt verbuchen', async () => {
    await o.patch(`/api/columns/${col(2)}`, { exitGate: { when: { op: 'all', items: [{ type: 'actor', mode: 'is', who: { kind: 'group', groupId: group } }] }, message: 'Nur die Kasse verbucht Zahlungen.', ownerOverride: false } });
    const c = await create(m, 'Rechnung Saalmiete');
    await setField(o, c.id, yes);
    expect((await move(a, c.id, col(2))).status).toBe(200);
    const r = await move(m, c.id, col(3));
    expect(r.status).toBe(422);
    expect(r.data.error).toBe('Die Karte darf „Prüfung“ noch nicht verlassen: Nur die Kasse verbucht Zahlungen.');
    expect((await move(a, c.id, col(3))).status).toBe(200);
  });

  it('Automationen halten sich an verbindliche Regeln; Personenbedingungen in Regeln', async () => {
    const r = await o.post<Automation>(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'Geprüft → weiter',
      trigger: { type: 'fieldChanged', fieldId: field, to: { op: 'anyOf', optionIds: [yes] } },
      when: { op: 'all', items: [] },
      actions: [{ type: 'move', columnId: col(2), placement: 'bottom' }],
    });
    expect(r.status).toBe(201);
    const c = await create(m, 'Rechnung Technik');
    await setField(m, c.id, yes); // Max hat angelegt und geprüft → Regel darf nicht weitergeben
    expect(await columnOf(c.id)).toBe(col(0));
    const [run] = await db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, r.data.id), eq(schema.automationRun.cardId, c.id)));
    expect(run!.result).toBe('failed');
    expect(run!.message).toContain('nimmt die Karte noch nicht an');
    await o.patch(`/api/automations/${r.data.id}`, { enabled: false });

    // Personenbedingung in einer Regel: nur wenn jemand anderes als die anlegende Person prüft
    const label = (await o.post<{ id: string }>(`/api/boards/${board}/labels`, { name: 'Vier Augen ok', color: 'green' })).data.id;
    const r2 = await o.post<Automation>(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'Vier Augen markieren',
      trigger: { type: 'fieldChanged', fieldId: field, to: { op: 'anyOf', optionIds: [yes] } },
      when: { op: 'all', items: [{ type: 'actor', mode: 'isNot', who: { kind: 'creator' } }] },
      actions: [{ type: 'labels', add: [label], remove: [] }],
    });
    expect(r2.status).toBe(201);
    const self = await create(m, 'Selbst geprüft');
    await setField(m, self.id, yes);
    const other = await create(m, 'Fremd geprüft');
    await setField(a, other.id, yes);
    const labelsOf = async (id: string) => (await db.select().from(schema.cardLabel).where(eq(schema.cardLabel.cardId, id))).map((l) => l.labelId);
    expect(await labelsOf(self.id)).toEqual([]);
    expect(await labelsOf(other.id)).toEqual([label]);
    await o.patch(`/api/automations/${r2.data.id}`, { enabled: false });
  });

  it('Vorlage/Export: Platzhalter, Regeln mit Gruppen fallen weg; Neuanlage übernimmt die Regel', async () => {
    const file = await o.get<{ template: { columns: { title: string; entryGate?: ColumnGate; exitGate?: ColumnGate }[] } }>(`/api/boards/${board}/export`);
    const gated = file.data.template.columns[2]!;
    expect(gated.exitGate).toBeUndefined();
    const items = gated.entryGate!.when.items as { type: string; fieldId?: string; who?: { fieldId?: string } }[];
    expect(items[0]!.fieldId).toBe('field:0');
    expect(items[1]!.who!.fieldId).toBe('field:0');
    const imp = await o.post<{ id: string }>('/api/import/kaba', { file: file.data, title: 'Kopie' });
    expect(imp.status, JSON.stringify(imp.data)).toBeLessThan(300);
    const copy = await o.get<{ columns: { entryGate: ColumnGate | null; position: string }[]; fields: { id: string }[] }>(`/api/boards/${imp.data.id}`);
    const g = [...copy.data.columns].sort((x, y) => (x.position < y.position ? -1 : 1))[2]!.entryGate!;
    expect((g.when.items[0] as { fieldId: string }).fieldId).toBe(copy.data.fields[0]!.id);
  });

  it('Gelöschtes Feld: Regel sperrt mit Reparaturhinweis (nichts geht still durch)', async () => {
    const c = await create(m, 'Nach Löschung');
    await setField(m, c.id, yes);
    await o.del(`/api/fields/${field}`);
    const r = await move(a, c.id, col(2));
    expect(r.status).toBe(422);
    expect(r.data.error).toContain('repariert');
  });
});
