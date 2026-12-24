import { beforeAll, expect, it } from 'vitest';
import type { ApprovalValue } from '@kaba/shared';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Snap = { columns: { id: string; title: string }[]; labels: { id: string; name: string }[]; fields: { id: string; name: string }[]; cards: { id: string; title: string; columnId: string; labelIds: string[] }[] };
type Card = { id: string; columnId: string; custom: Record<string, unknown>; labelIds: string[] };

/** 0.83 Paket E: Finanzvorlagen nutzen Spaltenregeln, Freigabe, laufende Nummern, berechnete Felder */
dbDescribe('Vorlagen Finanzen & Verwaltung (0.83)', () => {
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let b: ReturnType<typeof client>;
  let teamId: string;

  const board = async (templateId: string, withCards = false) => {
    const id = (await o.post<{ id: string }>('/api/boards', { title: templateId, templateId, withCards, teamId })).data.id;
    for (const e of ['k1@example.com', 'k2@example.com']) await o.post(`/api/boards/${id}/members`, { email: e, role: 'editor' });
    const s = (await o.get<Snap>(`/api/boards/${id}`)).data;
    const col = (t: string) => s.columns.find((x) => x.title === t)!.id;
    const field = (n: string) => s.fields.find((x) => x.name === n)!.id;
    const label = (n: string) => s.labels.find((x) => x.name === n)!.id;
    return { id, s, col, field, label };
  };
  const card = async (id: string) => {
    const [r] = await db.select().from(schema.card).where(eq(schema.card.id, id));
    return { columnId: r!.columnId, custom: (r!.custom ?? {}) as Record<string, unknown>, completed: !!r!.completedAt };
  };
  const labelsOf = async (id: string) => (await db.select({ l: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, id))).map((x) => x.l);
  const move = (c: ReturnType<typeof client>, id: string, columnId: string) => c.post(`/api/cards/${id}/move`, { columnId, beforeId: null, afterId: null });
  const set = (c: ReturnType<typeof client>, id: string, fieldId: string, value: unknown) => c.put(`/api/cards/${id}/fields`, { fieldId, value });

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const k1 = await createUser('k1@example.com', { name: 'Anna' });
    const k2 = await createUser('k2@example.com', { name: 'Bernd' });
    o = client(app, owner.cookie);
    a = client(app, k1.cookie);
    b = client(app, k2.cookie);
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Verein' })).data.id;
    for (const e of ['k1@example.com', 'k2@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
  });

  it('Rechnungseingang: Belegnummer, sachlich → Freigabe (zwei Personen ab 1.000 €), Zahlung nicht durch Freigebende', async () => {
    const t = await board('builtin:invoices', true);
    const year = new Date().getFullYear();
    // Beispielkarten sind schon nummeriert
    const nums = (await Promise.all(t.s.cards.map((c) => card(c.id)))).map((c) => c.custom[t.field('Belegnr.')]);
    expect(nums.filter(Boolean)).toHaveLength(t.s.cards.length);
    const c = (await o.post<Card>(`/api/boards/${t.id}/cards`, { columnId: t.col('Eingang'), title: 'Druckerei' })).data;
    expect((await card(c.id)).custom[t.field('Belegnr.')]).toBe(`ER-${year}-${String(t.s.cards.length + 1).padStart(4, '0')}`);
    await set(o, c.id, t.field('Betrag'), 1450);
    // Ohne „Sachlich richtig“ nicht in die Freigabe
    expect((await move(o, c.id, t.col('Freigabe'))).status).toBe(422);
    await set(o, c.id, t.field('Sachlich richtig'), true);
    expect((await card(c.id)).columnId).toBe(t.col('Freigabe'));
    // Anlegende Person darf nicht freigeben; ab 1.000 € zwei Freigaben
    const fid = t.field('Freigabe');
    expect((await o.post(`/api/cards/${c.id}/approval`, { fieldId: fid, decision: 'approve' })).status).toBe(422);
    expect((await a.post(`/api/cards/${c.id}/approval`, { fieldId: fid, decision: 'approve' })).status).toBe(200);
    expect(((await card(c.id)).custom[fid] as ApprovalValue).status).toBe('partial');
    expect((await move(a, c.id, t.col('Zur Zahlung'))).status).toBe(422);
    expect((await b.post(`/api/cards/${c.id}/approval`, { fieldId: fid, decision: 'approve' })).status).toBe(200);
    expect((await card(c.id)).columnId).toBe(t.col('Zur Zahlung'));
    // Wer freigegeben hat, zahlt nicht – die Anlegende schon (mit Zahltag)
    expect((await move(b, c.id, t.col('Bezahlt'))).status).toBe(422);
    await set(o, c.id, t.field('Bezahlt am'), `${year}-10-20`);
    expect((await move(o, c.id, t.col('Bezahlt'))).status).toBe(200);
    expect((await card(c.id)).completed).toBe(true);
    // Abgelegt: nur noch kommentieren
    expect((await move(o, c.id, t.col('Abgelegt'))).status).toBe(200);
    expect((await set(a, c.id, t.field('Kostenstelle'), 'Druck')).status).toBe(403);
  });

  it('Mahnwesen: Start bei 0, offen gesamt rechnet, Überfälligkeit erhöht Stufe und Gebühr', async () => {
    const t = await board('builtin:dunning');
    const c = (await o.post<Card>(`/api/boards/${t.id}/cards`, { columnId: t.col('Zu fakturieren'), title: 'Saalmiete' })).data;
    expect(String((await card(c.id)).custom[t.field('Rechnungsnr.')])).toMatch(/^RE-\d{4}-0001$/);
    expect((await move(o, c.id, t.col('Rechnung gestellt'))).status).toBe(422);
    await set(o, c.id, t.field('Betrag'), 350);
    expect((await move(o, c.id, t.col('Rechnung gestellt'))).status).toBe(200);
    let v = (await card(c.id)).custom;
    expect([v[t.field('Mahnstufe')], v[t.field('Mahngebühren')], v[t.field('Offen gesamt')]]).toEqual([0, 0, 350]);
    // Überfällig: Frist auf gestern
    const { scanOverdueAutomations } = await import('../src/automation.js');
    // „einmal je Frist“ – darum jedes Mal eine andere vergangene Frist (wie nach „Frist +10 Tage“)
    let back = 0;
    const overdue = async () => {
      const y = new Date(Date.now() - 86400000 * ++back).toISOString().slice(0, 10);
      await db.update(schema.card).set({ dueAt: new Date(`${y}T00:00:00.000Z`), dueHasTime: false }).where(eq(schema.card.id, c.id));
      await scanOverdueAutomations();
    };
    await overdue();
    v = (await card(c.id)).custom;
    expect((await card(c.id)).columnId).toBe(t.col('Gemahnt'));
    expect([v[t.field('Mahnstufe')], v[t.field('Mahngebühren')], v[t.field('Offen gesamt')]]).toEqual([1, 5, 355]);
    await overdue();
    await overdue();
    v = (await card(c.id)).custom;
    expect(v[t.field('Mahnstufe')]).toBe(3);
    expect((await card(c.id)).columnId).toBe(t.col('Gemahnt'));
    // nach der dritten Mahnung: Klärung, keine vierte Stufe
    await overdue();
    expect((await card(c.id)).columnId).toBe(t.col('Klärung'));
    expect((await card(c.id)).custom[t.field('Mahnstufe')]).toBe(3);
    expect(await labelsOf(c.id)).toContain(t.label('Klärung'));
  });

  it('Auslagen: Fahrtkosten gerechnet, ohne Beleg in die Rückfrage, Beleg nachgereicht → Prüfung', async () => {
    const t = await board('builtin:expenses');
    const c = (await a.post<Card>(`/api/boards/${t.id}/cards`, { columnId: t.col('Eingereicht'), title: 'Blumen' })).data;
    expect((await card(c.id)).columnId).toBe(t.col('Rückfrage'));
    expect(await labelsOf(c.id)).toContain(t.label('Beleg fehlt'));
    // Prüfung nur mit Beleg oder Kilometern
    expect((await move(a, c.id, t.col('Prüfung & Freigabe'))).status).toBe(422);
    await set(a, c.id, t.field('Kilometer'), 148);
    expect((await card(c.id)).custom[t.field('Fahrtkosten')]).toBe(44.4);
    expect((await move(a, c.id, t.col('Prüfung & Freigabe'))).status).toBe(200);
  });

  it('Monatsabschluss: abschließen nur, wer nicht zur Kontrolle gegeben hat', async () => {
    const t = await board('builtin:monthclose', true);
    const c = t.s.cards[0]!;
    expect((await move(a, c.id, t.col('Zur Kontrolle'))).status).toBe(200);
    expect((await move(a, c.id, t.col('Erledigt'))).status).toBe(422);
    expect((await move(b, c.id, t.col('Erledigt'))).status).toBe(200);
    expect((await card(c.id)).completed).toBe(true);
  });

  it('Haushalt: Abweichung gerechnet, Ausgabe über Plan bekommt Label, wieder im Plan nicht mehr', async () => {
    const t = await board('builtin:budget');
    const c = (await o.post<Card>(`/api/boards/${t.id}/cards`, { columnId: t.col('Laufend'), title: 'Hallenmiete' })).data;
    await o.patch(`/api/cards/${c.id}/labels`, { add: [t.label('Ausgabe')], remove: [] });
    await set(o, c.id, t.field('Plan'), 1000);
    await set(o, c.id, t.field('Ist'), 1200);
    expect((await card(c.id)).custom[t.field('Abweichung')]).toBe(200);
    expect(await labelsOf(c.id)).toContain(t.label('Über Plan'));
    await set(o, c.id, t.field('Ist'), 900);
    expect(await labelsOf(c.id)).not.toContain(t.label('Über Plan'));
  });

  it('Projekt mit Prüfung (Fassung 4): Erledigt nur mit Freigabe, nicht durch Zuständige', async () => {
    const t = await board('builtin:project');
    const c = (await a.post<Card>(`/api/boards/${t.id}/cards`, { columnId: t.col('In Arbeit'), title: 'Bericht' })).data;
    await a.patch(`/api/cards/${c.id}/assignees`, { add: [(await db.select().from(schema.user).where(eq(schema.user.email, 'k1@example.com')))[0]!.id], remove: [] });
    expect((await move(a, c.id, t.col('Erledigt'))).status).toBe(422);
    const fid = t.field('Freigabe');
    expect((await a.post(`/api/cards/${c.id}/approval`, { fieldId: fid, decision: 'approve' })).status).toBe(422);
    expect((await b.post(`/api/cards/${c.id}/approval`, { fieldId: fid, decision: 'approve' })).status).toBe(200);
    const after = await card(c.id);
    expect(after.columnId).toBe(t.col('Erledigt'));
    expect(after.completed).toBe(true);
  });
});
