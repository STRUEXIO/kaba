import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;

/** Einfacher CSV-Leser für Semikolon, Anführungszeichen und Zeilenumbrüche in Zellen */
function parseCsv(text: string): string[][] {
  const t = text.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (q) {
      if (ch === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ';') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && t[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else cell += ch;
  }
  return rows;
}

dbDescribe('Karten-Export CSV (Z01, E01)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let viewer: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let otherField: string;
  let fieldSel: string;
  let labelId: string;
  const ids: Record<string, string> = {};
  const ver: Record<string, number> = {};
  const o = () => client(app, owner.cookie);

  const csv = async (cookie: string, body: Record<string, unknown>) => {
    const res = await app.request(`/api/boards/${boardId}/export/cards.csv`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', origin: 'http://localhost:3999' },
      body: JSON.stringify(body),
    });
    return { status: res.status, rows: res.status === 200 ? parseCsv(await res.text()) : [], type: res.headers.get('content-type') };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga Owner' });
    viewer = await createUser('viewer@example.com', { name: 'Vera Viewer' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    boardId = (await o().post<{ id: string }>('/api/boards', { title: 'Messe' })).data.id;
    await o().post(`/api/boards/${boardId}/members`, { email: 'viewer@example.com', role: 'viewer' });
    const snap = (await o().get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data;
    labelId = (await o().post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Druck', color: 'orange' })).data.id;
    fieldSel = (
      await o().post<{ id: string }>(`/api/boards/${boardId}/fields`, {
        name: 'Größe',
        type: 'select',
        options: [
          { id: 'a4', label: 'A4', color: 'blue' },
          { id: 'a3', label: 'A3', color: 'green' },
        ],
      })
    ).data.id;
    const other = (await o().post<{ id: string }>('/api/boards', { title: 'Anderes' })).data.id;
    otherField = (await o().post<{ id: string }>(`/api/boards/${other}/fields`, { name: 'Größe', type: 'text' })).data.id;
    const mk = async (key: string, title: string, col = 0) => {
      const r = (await o().post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: snap.columns[col]!.id, title })).data;
      ids[key] = r.id;
      ver[key] = r.version;
    };
    await mk('formel', '=SUMME(A1:A9)');
    await mk('sep', 'Flyer; "Entwurf" fertig');
    await mk('done', 'Plakate drucken', 1);
    await mk('arch', 'Altes Thema');
    await mk('plus', '+49 Hotline');
    await o().patch(`/api/cards/${ids.formel}`, { description: '<p>Erste Zeile</p><ul><li>Punkt</li></ul>', dueAt: '2026-11-03T00:00:00.000Z', dueHasTime: false, priority: 3, expectedVersion: ver.formel });
    await o().put(`/api/cards/${ids.formel}/labels`, { ids: [labelId] });
    await o().put(`/api/cards/${ids.formel}/assignees`, { ids: [owner.id] });
    await o().put(`/api/cards/${ids.formel}/fields`, { fieldId: fieldSel, value: 'a3' });
    expect((await o().patch(`/api/cards/${ids.done}`, { completed: true, expectedVersion: ver.done })).status).toBe(200);
    await o().del(`/api/cards/${ids.arch}`);
  });

  it('Gesamtes Board: alle Treffer, Archiv standardmäßig aus, Formeln entschärft', async () => {
    const r = await csv(owner.cookie, { scope: 'all', fields: ['id', 'title', 'status', 'labels', 'priority', 'due', 'assignees', 'description', `f:${fieldSel}`] });
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/text\/csv/);
    const [head, ...rows] = r.rows;
    expect(head).toEqual(['Karten-ID', 'Titel', 'Status', 'Labels', 'Priorität', 'Frist (Datum bzw. Europe/Berlin)', 'Zuständig', 'Beschreibung', 'Größe']);
    expect(rows).toHaveLength(4);
    const byId = Object.fromEntries(rows.map((x) => [x[0], x]));
    expect(byId[ids.formel!]!.slice(1)).toEqual(["'=SUMME(A1:A9)", 'Offen', 'Druck', 'Hoch', '2026-11-03', 'Olga Owner', 'Erste Zeile\n• Punkt', 'A3']);
    expect(byId[ids.sep!]![1]).toBe('Flyer; "Entwurf" fertig');
    expect(byId[ids.plus!]![1]).toBe("'+49 Hotline");
    expect(byId[ids.done!]![2]).toBe('Erledigt');
    expect(byId[ids.arch!]).toBeUndefined();
  });

  it('Archiv auf Wunsch; Umfang „gefiltert“ und „ausgewählt“; Zählung = Zeilen', async () => {
    const withArch = await csv(owner.cookie, { scope: 'all', includeArchived: true, fields: ['id', 'status'] });
    expect(withArch.rows.slice(1).find((x) => x[0] === ids.arch)?.[1]).toBe('Archiviert');
    const filter = { labels: [labelId] };
    const count = await o().post<{ count: number }>(`/api/boards/${boardId}/export/count`, { scope: 'filtered', filter, fields: ['id'] });
    const filtered = await csv(owner.cookie, { scope: 'filtered', filter, fields: ['id'] });
    expect(count.data.count).toBe(1);
    expect(filtered.rows.length - 1).toBe(count.data.count);
    // „Gesamtes Board“ ignoriert mitgeschickte Filter
    expect((await csv(owner.cookie, { scope: 'all', filter, fields: ['id'] })).rows.length - 1).toBe(4);
    const sel = await csv(owner.cookie, { scope: 'selected', cardIds: [ids.sep, ids.done], fields: ['id'] });
    expect(sel.rows.slice(1).map((x) => x[0]).sort()).toEqual([ids.sep, ids.done].sort());
    // Erledigte ausblenden: gleiche Regel wie überall (Haken)
    expect((await csv(owner.cookie, { scope: 'filtered', filter: { completed: 'hide' }, fields: ['id'] })).rows.length - 1).toBe(3);
  });

  it('Rechte: Leser dürfen, Fremde nicht; fremde Felder werden nicht vermischt (F02)', async () => {
    expect((await csv(viewer.cookie, { scope: 'all', fields: ['id'] })).status).toBe(200);
    expect((await csv(fremd.cookie, { scope: 'all', fields: ['id'] })).status).toBe(404);
    // Ausgewählte Karte eines fremden Boards taucht nie auf
    const other = (await o().post<{ id: string }>('/api/boards', { title: 'Geheim' })).data.id;
    const cols = (await o().get<{ columns: { id: string }[] }>(`/api/boards/${other}`)).data.columns;
    const secret = (await o().post<{ id: string }>(`/api/boards/${other}/cards`, { columnId: cols[0]!.id, title: 'Geheim' })).data.id;
    const sel = await csv(viewer.cookie, { scope: 'selected', cardIds: [secret, ids.sep], fields: ['id', 'title'] });
    expect(sel.rows.slice(1).map((x) => x[1])).toEqual(['Flyer; "Entwurf" fertig']);
    const r = await csv(owner.cookie, { scope: 'all', fields: ['id', `f:${otherField}`, 'unbekannt'] });
    expect(r.rows[0]).toEqual(['Karten-ID']);
  });
});
