import { beforeAll, expect, it } from 'vitest';
import type { CardSummary } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

/** 0.44: Offline angelegte und wiederholt übertragene Änderungen */
dbDescribe('Offline-Übertragung (0.44)', () => {
  let A: ReturnType<typeof client>;
  let boardId: string;
  let col: string;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const u = await createUser('anna@example.com', { first: true, name: 'Anna' });
    A = client(app, u.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Unterwegs' })).data.id;
    col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
  });

  it('Karte mit Browser-ID anlegen; Wiederholung liefert dieselbe Karte statt einer zweiten', async () => {
    const id = '0b7c3d9e-1111-4a2b-9c3d-123456789abc';
    const body = { id, columnId: col, title: 'Offline angelegt', opId: 'op-offline-create-1' };
    const r1 = await A.post<CardSummary>(`/api/boards/${boardId}/cards`, body);
    expect(r1.status).toBe(201);
    expect(r1.data.id).toBe(id);
    const r2 = await A.post<CardSummary>(`/api/boards/${boardId}/cards`, body);
    expect(r2.status).toBe(200);
    expect(r2.data.id).toBe(id);
    const snap = (await A.get<{ cards: CardSummary[] }>(`/api/boards/${boardId}`)).data;
    expect(snap.cards.filter((c) => c.title === 'Offline angelegt')).toHaveLength(1);
    // Dieselbe ID mit anderer Operation: abgelehnt
    expect((await A.post(`/api/boards/${boardId}/cards`, { ...body, opId: 'op-offline-create-2' })).status).toBe(409);
  });

  it('PATCH-Wiederholung nach verlorener Antwort ist kein Konflikt; echte fremde Änderung schon', async () => {
    const c = (await A.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Alt' })).data;
    const p = { title: 'Neu', expectedVersion: c.version, opId: 'op-offline-patch-1' };
    const r1 = await A.patch<CardSummary>(`/api/cards/${c.id}`, p);
    expect(r1.status).toBe(200);
    const r2 = await A.patch<CardSummary>(`/api/cards/${c.id}`, p);
    expect(r2.status).toBe(200);
    expect(r2.data.version).toBe(r1.data.version);
    const r3 = await A.patch<{ card?: CardSummary }>(`/api/cards/${c.id}`, { title: 'Anders', expectedVersion: c.version, opId: 'op-offline-patch-2' });
    expect(r3.status).toBe(409);
    expect(r3.data.card?.title).toBe('Neu');
  });

  it('0.45: Labels und Zuständige als Änderung – gleichzeitige Änderungen gehen nicht verloren', async () => {
    const c = (await A.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Labels' })).data;
    const l1 = (await A.post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Eins', color: 'blue' })).data.id;
    const l2 = (await A.post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Zwei', color: 'green' })).data.id;
    // Gerät A setzt l1, Gerät B (offline, sah keine Labels) setzt l2 – beide bleiben
    await A.patch(`/api/cards/${c.id}/labels`, { add: [l1] });
    let r = await A.patch<CardSummary>(`/api/cards/${c.id}/labels`, { add: [l2] });
    expect(r.data.labelIds.sort()).toEqual([l1, l2].sort());
    // Wiederholung ist harmlos; Entfernen wirkt nur auf das Genannte
    await A.patch(`/api/cards/${c.id}/labels`, { add: [l2] });
    r = await A.patch<CardSummary>(`/api/cards/${c.id}/labels`, { remove: [l1] });
    expect(r.data.labelIds).toEqual([l2]);
    const me = (await A.get<{ id: string }>('/api/me')).data.id;
    r = await A.patch<CardSummary>(`/api/cards/${c.id}/assignees`, { add: [me] });
    expect(r.data.assigneeIds).toEqual([me]);
    r = await A.patch<CardSummary>(`/api/cards/${c.id}/assignees`, { remove: [me] });
    expect(r.data.assigneeIds).toEqual([]);
  });

  it('0.45: Checklistenpunkt mit Browser-ID; Wiederholung liefert denselben Punkt', async () => {
    const c = (await A.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Liste' })).data;
    const id = '0b7c3d9e-2222-4a2b-9c3d-123456789abc';
    expect((await A.post(`/api/cards/${c.id}/checklist`, { id, text: 'Kabel' })).status).toBe(201);
    const again = await A.post<{ id: string }>(`/api/cards/${c.id}/checklist`, { id, text: 'Kabel' });
    expect(again.status).toBe(200);
    expect(again.data.id).toBe(id);
    const other = (await A.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Andere' })).data;
    expect((await A.post(`/api/cards/${other.id}/checklist`, { id, text: 'X' })).status).toBe(409);
    const detail = (await A.get<{ checklist: { id: string }[] }>(`/api/cards/${c.id}`)).data;
    expect(detail.checklist.map((i) => i.id)).toEqual([id]);
  });

  it('0.46: Feld offline – nur wenn der gesehene Wert noch gilt; Archivieren/Wiederherstellen wiederholbar', async () => {
    const c = (await A.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Felder' })).data;
    const f = (await A.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Budget', type: 'number' })).data.id;
    // Gesehen: leer → 100 übernehmen
    let r = await A.put<CardSummary>(`/api/cards/${c.id}/fields`, { fieldId: f, value: 100, checkExpected: true, expected: null });
    expect(r.status).toBe(200);
    // Wiederholung (gesehen leer, jetzt 100 = neuer Wert) ist kein Konflikt
    r = await A.put<CardSummary>(`/api/cards/${c.id}/fields`, { fieldId: f, value: 100, checkExpected: true, expected: null });
    expect(r.status).toBe(200);
    // Jemand anderes hat 250 gesetzt; eigene Offline-Änderung (gesehen 100) → 409 mit aktuellem Stand
    await A.put(`/api/cards/${c.id}/fields`, { fieldId: f, value: 250 });
    const k = await A.put<{ card?: CardSummary; error?: string }>(`/api/cards/${c.id}/fields`, { fieldId: f, value: 120, checkExpected: true, expected: 100 });
    expect(k.status).toBe(409);
    expect(k.data.card?.custom[f]).toBe(250);
    expect(k.data.error).toMatch(/Budget/);
    // Archivieren zweimal, Wiederherstellen zweimal – je ein Verlaufseintrag
    expect((await A.del(`/api/cards/${c.id}`)).status).toBe(204);
    expect((await A.del(`/api/cards/${c.id}`)).status).toBe(204);
    expect((await A.post(`/api/cards/${c.id}/restore`)).status).toBe(200);
    expect((await A.post(`/api/cards/${c.id}/restore`)).status).toBe(200);
    const act = (await A.get<{ type: string }[] | { items: { type: string }[] }>(`/api/cards/${c.id}/activity`)).data;
    const list = Array.isArray(act) ? act : act.items;
    expect(list.filter((a) => a.type === 'archived')).toHaveLength(1);
    expect(list.filter((a) => a.type === 'restored')).toHaveLength(1);
  });
});
