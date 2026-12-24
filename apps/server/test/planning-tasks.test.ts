import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { defaultPlanPrefs, planAddDays, type PlanTask } from '@kaba/shared';
import { db, schema, sql } from '../src/db/index.js';
import { planAccount } from '../src/planning/schema.js';
import { grantUser } from '../src/grants.js';
import { timeline, saveBlock, previewBlock, taskPlanning, removeBlock } from '../src/planning/service.js';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers.js';

dbDescribe('Karten und persönliche Tagesplanung', () => {
  let owner: Awaited<ReturnType<typeof createUser>>, other: typeof owner;
  let o: ReturnType<typeof client>, x: typeof o, anon: typeof o;
  let board: string, column: string;
  const from = planAddDays(new Date().toISOString().slice(0, 10), 1), to = planAddDays(from, 7);
  const at = (h: number, day = from) => `${day}T${String(h).padStart(2, '0')}:00:00.000Z`;
  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    owner = await createUser('planner-owner@example.invalid', { first: true });
    other = await createUser('planner-other@example.invalid');
    o = client(app, owner.cookie); x = client(app, other.cookie); anon = client(app);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Planung' })).data.id;
    column = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns[0]!.id;
    await db.insert(planAccount).values({ userId: owner.id, prefs: { ...defaultPlanPrefs('UTC'), confirmed: true, windows: Object.fromEntries([0,1,2,3,4,5,6].map(d => [String(d), [{ start:'09:00', end:'17:00' }]])) } });
  });
  afterAll(async () => { await sql.end(); });
  async function card(assigned = true) {
    const result = await o.post<{ id: string }>(`/api/boards/${board}/cards`, { title: 'Aufgabe '+randomUUID(), columnId: column });
    expect(result.status).toBe(201);
    if (assigned) await db.insert(schema.cardAssignee).values({ cardId: result.data.id, userId: owner.id });
    return result.data.id;
  }
  const block = (taskId: string) => ({ id: randomUUID(), opId: randomUUID(), expectedVersion: 0, taskId, title:'', kind:'task' as const, start:at(10), end:at(11), zone:'UTC', state:'planned' as const });
  async function save(b: ReturnType<typeof block>) {
    const preview = await previewBlock(owner.id, b);
    return saveBlock(owner.id, { ...b, confirmation: preview.confirmation });
  }
  it('zeigt Start und Frist als nicht belegende Hinweise und aktualisiert sie aus der Karte', async () => {
    const id = await card();
    await db.update(schema.card).set({ startAt:new Date(at(9)),startHasTime:true,dueAt:new Date(at(17,planAddDays(from,3))),dueHasTime:true }).where(eq(schema.card.id,id));
    const view = await timeline(owner.id,from,to,'UTC');
    const dates = view.items.filter(i=>i.id.startsWith(`task:${id}:`));
    expect(dates).toHaveLength(2);
    expect(dates.map(i=>[i.taskDate,i.busy,i.start===i.end])).toEqual([['start',false,true],['due',false,true]]);
    expect(view.days.every(d=>d.freeMinutes===480)).toBe(true);
    const c=(await o.get<{version:number}>(`/api/cards/${id}`)).data;
    expect((await o.patch(`/api/cards/${id}`,{dueAt:at(16,planAddDays(from,4)),dueHasTime:true,expectedVersion:c.version})).status).toBe(200);
    expect((await timeline(owner.id,from,to,'UTC')).items.find(i=>i.id===`task:${id}:due`)?.start).toBe(at(16,planAddDays(from,4)));
  });
  it('behält ganztägige Daten und ordnet Zeitpunkte an Bereichsgrenzen richtig zu', async () => {
    const id=await card();
    await db.update(schema.card).set({startAt:new Date(at(0)),startHasTime:true,dueAt:new Date(at(0,planAddDays(from,1))),dueHasTime:false}).where(eq(schema.card.id,id));
    const day=await timeline(owner.id,from,planAddDays(from,1),'UTC');
    expect(day.items.find(i=>i.id===`task:${id}:start`)?.start).toBe(at(0));
    expect(day.items.find(i=>i.id===`task:${id}:due`)).toBeUndefined();
    // Neue Person ohne gespeicherte Zone: Datum ohne Uhrzeit bleibt in jeder Zone derselbe Tag.
    await db.transaction(tx => grantUser(tx, board, other.id, 'viewer', owner.id));
    await db.insert(schema.cardAssignee).values({cardId:id,userId:other.id});
    for(const zone of ['America/New_York','Pacific/Kiritimati']) {
      const view=await timeline(other.id,from,to,zone);
      expect(view.items.find(i=>i.id===`task:${id}:due`)).toMatchObject({start:null,startDay:planAddDays(from,1),endDay:planAddDays(from,2),busy:false});
    }
  });
  it('zeigt selbst eingeplante Aufgaben auch am späteren Fristtag ohne erneuten Arbeitsblock', async () => {
    const id=await card(false), due=planAddDays(from,10);
    await db.update(schema.card).set({dueAt:new Date(at(12,due)),dueHasTime:true}).where(eq(schema.card.id,id));
    expect((await timeline(owner.id,due,planAddDays(due,1),'UTC')).items.some(i=>i.id===`task:${id}:due`)).toBe(false);
    await save(block(id));
    expect((await timeline(owner.id,due,planAddDays(due,1),'UTC')).items.find(i=>i.id===`task:${id}:due`)).toMatchObject({busy:false});
  });
  it('bearbeitet denselben Block, ohne Kartendaten oder Version zu ändern; alte Versionen scheitern', async () => {
    const id=await card(), b=block(id);
    const [before]=await db.select().from(schema.card).where(eq(schema.card.id,id));
    await save(b);
    let read=await o.get<PlanTask>(`/api/me/planning/tasks/${id}?zone=UTC`);
    expect(read.status).toBe(200); expect(read.data.blocks).toHaveLength(1);
    const edit={...b,opId:randomUUID(),expectedVersion:read.data.blocks[0]!.version,start:at(12),end:at(13)};
    await save(edit);
    read=await o.get<PlanTask>(`/api/me/planning/tasks/${id}?zone=UTC`);
    expect(read.data.blocks).toHaveLength(1); expect(read.data.blocks[0]).toMatchObject({id:b.id,start:at(12),end:at(13),version:2});
    expect((await timeline(owner.id,from,to,'UTC')).items.find(i=>i.id===b.id)?.block).toEqual(read.data.blocks[0]);
    expect((await db.select().from(schema.card).where(eq(schema.card.id,id)))[0]).toEqual(before);
    await expect(saveBlock(owner.id,{...edit,opId:randomUUID()})).rejects.toThrow();
    await removeBlock(owner.id,b.id,randomUUID(),2);
    expect((await taskPlanning(owner.id,id,'UTC')).blocks).toEqual([]);
  });
  it('zeigt Mitlesenden nur ihre eigenen Blöcke und verweigert anonyme und fremde Zugriffe', async () => {
    const id=await card(), b=block(id); await save(b);
    const visible=await x.get<PlanTask>(`/api/me/planning/tasks/${id}?zone=UTC`);
    expect(visible.status).toBe(200); expect(visible.data.blocks).toEqual([]);
    expect((await anon.get(`/api/me/planning/tasks/${id}?zone=UTC`)).status).not.toBe(200);
    expect((await x.get(`/api/me/planning/tasks/${randomUUID()}?zone=UTC`)).status).toBe(404);
    await o.del(`/api/boards/${board}/members/${other.id}`);
    expect((await x.get(`/api/me/planning/tasks/${id}?zone=UTC`)).status).toBe(404);
    expect((await timeline(other.id,from,to,'UTC')).items).toEqual([]);
  });
  it('entfernt Hinweise erledigter Karten und gibt zukünftig eingeplante Zeit frei', async () => {
    const id=await card(), b=block(id); await save(b);
    await db.update(schema.card).set({dueAt:new Date(at(16)),completedAt:new Date()}).where(eq(schema.card.id,id));
    const view=await timeline(owner.id,from,to,'UTC');
    expect(view.items.some(i=>i.id.startsWith(`task:${id}:`))).toBe(false);
    expect(view.items.find(i=>i.id===b.id)).toMatchObject({busy:false,block:{state:'inactive'}});
    expect((await taskPlanning(owner.id,id,'UTC')).blocks[0]?.state).toBe('inactive');
  });
});
