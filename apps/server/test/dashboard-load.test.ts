/*
 * Lastmessung Übersicht (A13): 10.000 Karten in 50 Boards, 12 Bausteine.
 * Nur mit KABA_LOAD=1 (dauert), nicht Teil der normalen Prüfung.
 */
import { describe, expect, it } from 'vitest';
import type { DashboardDataResponse, Widget } from '@kaba/shared';
import { client, createUser, hasDb, makeApp, resetDatabase } from './helpers';

const W = (id: string, type: Widget['type'], config: Record<string, unknown> = {}, filter = {}): Widget => ({ id, type, size: 6, title: null, filter, config }) as Widget;

describe.skipIf(!hasDb || !process.env.KABA_LOAD)('Last: Übersicht mit 10.000 Karten', () => {
  it('12 Bausteine über 50 Boards', async () => {
    await resetDatabase();
    const app = await makeApp();
    const u = await createUser('last@example.com', { first: true });
    const c = client(app, u.cookie);
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push((await c.post<{ id: string }>('/api/boards', { title: `Board ${i}` })).data.id);
    const { sql } = await import('../src/db/index.js');
    const t0 = Date.now();
    await sql.unsafe(`
      insert into card (board_id, column_id, position, title, due_at, due_has_time, priority, completed_at, blocked)
      select b.id, col.id, lpad(g::text, 8, '0'), 'Karte ' || g,
        case when g % 3 = 0 then now() + ((g % 40) - 20) * interval '1 day' end, false, g % 5,
        case when g % 4 = 0 then now() - (g % 60) * interval '1 day' end, g % 50 = 0
      from (select id, row_number() over () as rn from board) b
      cross join generate_series(1, 200) g
      join lateral (select id from board_column where board_id = b.id order by position offset (g % 3) limit 1) col on true`);
    await sql.unsafe(`insert into card_assignee (card_id, user_id) select id, '${u.id}' from card where random() < 0.5`);
    const n = (await sql.unsafe('select count(*)::int as n from card'))[0]!.n;
    console.log(`Daten angelegt: ${n} Karten in ${Date.now() - t0} ms`);
    expect(n).toBe(10000);
    const widgets = [
      W('widget01', 'deadlines'),
      W('widget02', 'tasks', { rows: 10, sort: 'due' }),
      W('widget03', 'tasks', { rows: 10, sort: 'priority' }, { assignees: ['none'] }),
      W('widget04', 'blocked', { rows: 10 }),
      W('widget05', 'ready', { rows: 10 }),
      W('widget06', 'agenda', { days: 14, rows: 10 }),
      W('widget07', 'boards', { source: 'selected', boardIds: ids.slice(0, 10), rows: 10 }),
      W('widget08', 'flow'),
      W('widget09', 'time'),
      W('widget10', 'activity', { rows: 10 }),
      W('widget11', 'links', { items: [] }),
      W('widget12', 'deadlines', {}, { assignees: ['me'] }),
    ];
    const filter = { boards: { mode: 'all' }, assignees: [], priority: [], due: [], days: 90 };
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const s = Date.now();
      const r = await c.post<DashboardDataResponse>('/api/dashboard-data', { filter, widgets });
      times.push(Date.now() - s);
      expect(r.status).toBe(200);
      expect(r.data.results.every((x) => x.status === 'ok')).toBe(true);
    }
    console.log(`Übersicht: kalt ${times[0]} ms, warm ${times[1]} / ${times[2]} ms`);
    const s = Date.now();
    await c.post('/api/dashboard-data/items', { filter, set: 'open', sort: 'due', offset: 0, limit: 50 });
    console.log(`Trefferliste „offen“: ${Date.now() - s} ms`);
  }, 300_000);
});
