import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { CalendarPlanningData, DashFilter, Widget, WidgetData } from '@kaba/shared';
import { db, schema, sql } from '../src/db/index.js';
import { planBlock } from '../src/planning/schema.js';
import { grantUser } from '../src/grants.js';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers.js';

dbDescribe('Persönliche Aufgabenblöcke im Übersichtskalender', () => {
  let owner: Awaited<ReturnType<typeof createUser>>, other: typeof owner;
  let o: ReturnType<typeof client>, x: typeof o, anon: typeof o;
  let board: string, column: string, task: string, own: string, foreign: string;
  const filter: DashFilter = { boards:{mode:'all'},assignees:[],priority:[],due:[],days:30 };
  const widget: Extract<Widget,{type:'calendar'}> = {id:'calendar',type:'calendar',size:12,title:null,filter:{},config:{range:'month',dates:'due',look:'blocks',show:['time','board','assignees'],color:'status',done:false,hours:[7,19]}};
  const body = {filter,widget,anchor:'2026-11-03',zone:'Europe/Berlin'};
  const read = (c=o, patch: Partial<typeof body>={}) => c.post<CalendarPlanningData>('/api/me/planning/overview',{...body,...patch});
  beforeAll(async () => {
    await resetDatabase(); const app=await makeApp();
    owner=await createUser('overview-owner@example.invalid',{first:true}); other=await createUser('overview-other@example.invalid');
    o=client(app,owner.cookie);x=client(app,other.cookie);anon=client(app);
    board=(await o.post<{id:string}>('/api/boards',{title:'Gemeinsames Board'})).data.id;
    column=(await o.get<{columns:{id:string}[]}>(`/api/boards/${board}`)).data.columns[0]!.id;
    task=(await o.post<{id:string}>(`/api/boards/${board}/cards`,{title:'Aufgabe ohne Frist',columnId:column})).data.id;
    await db.transaction(tx=>grantUser(tx,board,other.id,'viewer',owner.id));
    await db.update(schema.card).set({priority:3}).where(eq(schema.card.id,task));
    await db.insert(schema.cardAssignee).values({cardId:task,userId:owner.id});
    own=randomUUID();foreign=randomUUID();
    const base={taskId:task,kind:'task' as const,startAt:new Date('2026-11-04T09:00Z'),endAt:new Date('2026-11-04T10:00Z'),zone:'Europe/Berlin'};
    await db.insert(planBlock).values([
      {...base,id:own,userId:owner.id}, {...base,id:foreign,userId:other.id},
      {...base,id:randomUUID(),userId:owner.id,startAt:new Date('2026-11-27T11:00Z'),endAt:new Date('2026-11-27T12:00Z'),state:'performed'},
      {...base,id:randomUUID(),userId:owner.id,state:'inactive'},
      {...base,id:randomUUID(),userId:owner.id,state:'skipped'},
      {...base,id:randomUUID(),userId:owner.id,kind:'focus',taskId:null,title:'Privater Fokus'},
    ]);
  });
  afterAll(async()=>{await sql.end();});
  it('zeigt auch Aufgaben ohne Frist, mehrere Blöcke und den gesamten Monat – nur eigene',async()=>{
    const r=await read();expect(r.status).toBe(200);expect(r.data.blocks).toHaveLength(2);
    expect(r.data.blocks[0]).toMatchObject({id:own,start:'2026-11-04T09:00:00.000Z',card:{id:task,dueAt:null,priority:3}});
    expect(r.data.blocks[1]?.state).toBe('performed');
    expect((await read(x)).data.blocks.map(b=>b.id)).toEqual([foreign]);
    expect(r.data.people[owner.id]).toBeTruthy();expect(r.data.more).toBe(0);
    expect((await anon.post('/api/me/planning/overview',body)).status).not.toBe(200);
  });
  it('beachtet Board-, Zuständigkeits- und Prioritätsfilter samt Widget-Überschreibung',async()=>{
    expect((await read(o,{filter:{...filter,boards:{mode:'selected',ids:[]}}})).data.blocks).toEqual([]);
    expect((await read(o,{filter:{...filter,priority:[1]}})).data.blocks).toEqual([]);
    expect((await read(o,{filter:{...filter,assignees:[other.id]}})).data.blocks).toEqual([]);
    expect((await read(o,{filter:{...filter,priority:[1]},widget:{...widget,filter:{priority:[3]}}})).data.blocks).toHaveLength(2);
  });
  it('hält persönliche Blöcke aus gemeinsamen Kalenderdaten und Übersichtsexporten heraus',async()=>{
    const regular=await o.post<Extract<WidgetData,{type:'calendar'}>>('/api/dashboard-data/calendar',body);
    expect(regular.status).toBe(200);expect(regular.data.cards).toEqual([]);
    expect(JSON.stringify(regular.data)).not.toContain(own);
    await db.update(schema.card).set({dueAt:new Date('2026-11-06T16:00Z'),dueHasTime:true}).where(eq(schema.card.id,task));
    const due=await o.post<Extract<WidgetData,{type:'calendar'}>>('/api/dashboard-data/calendar',body);
    expect(due.data.cards[0]?.dueAt).toBe('2026-11-06T16:00:00.000Z');
    expect((await read()).data.blocks[0]?.start).toBe('2026-11-04T09:00:00.000Z');
  });
  it('übernimmt Umplanung/Löschen und verliert nach Rechteentzug sofort die Aufgabe',async()=>{
    await db.update(planBlock).set({startAt:new Date('2026-11-05T13:00Z'),endAt:new Date('2026-11-05T14:00Z')}).where(eq(planBlock.id,own));
    expect((await read()).data.blocks.find(b=>b.id===own)?.start).toBe('2026-11-05T13:00:00.000Z');
    await db.delete(planBlock).where(eq(planBlock.id,own));
    expect((await read()).data.blocks.some(b=>b.id===own)).toBe(false);
    await o.del(`/api/boards/${board}/members/${other.id}`);
    const revoked=await read(x);expect(revoked.status).toBe(200);expect(revoked.data.blocks).toEqual([]);expect(revoked.data.boards).toEqual([]);
    await db.update(schema.card).set({archivedAt:new Date()}).where(eq(schema.card.id,task));
    expect((await read()).data.blocks).toEqual([]);
  });
});
