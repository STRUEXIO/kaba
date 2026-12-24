import { expect, it } from 'vitest';
import type { CalendarPlanningData, CalCard } from '@kaba/shared';
import { calendarEventKey, planningCalendarEvents } from './calendarPlanning';

const card = {id:'card',startAt:null,dueAt:'2026-11-06T16:00:00Z',startHasTime:false,dueHasTime:true} as CalCard;
const data = (start:string,end:string): CalendarPlanningData => ({blocks:[{id:'one',start,end,state:'planned',card}],boards:[],labels:[],people:{},more:0});
it('stellt den Block an seinem Arbeitstag dar, ohne die Frist oder die Karte zu verändern',()=>{
  const e=planningCalendarEvents(data('2026-11-04T09:00Z','2026-11-04T10:00Z'),['2026-11-04'],'Europe/Berlin')[0]!;
  expect(e.card).toBe(card);expect(e.startDay).toBe('2026-11-04');expect(e.startTime).toBe('2026-11-04T09:00:00.000Z');
  expect(card.dueAt).toBe('2026-11-06T16:00:00Z');expect(e.timed).toBe(true);
});
it('schneidet Mitternachtsblöcke exakt und vermeidet einen leeren Folgetag',()=>{
  const days=['2026-11-04','2026-11-05'];
  const events=planningCalendarEvents(data('2026-11-04T22:00Z','2026-11-05T01:00Z'),days,'Europe/Berlin');
  expect(events).toHaveLength(2);expect(events[0]?.endTime).toBe('2026-11-04T23:00:00.000Z');expect(events[1]?.startTime).toBe(events[0]?.endTime);
  expect(planningCalendarEvents(data('2026-11-04T22:00Z','2026-11-04T23:00Z'),days,'Europe/Berlin')).toHaveLength(1);
});
it('verwendet eindeutige Schlüssel für mehrere Blöcke derselben Aufgabe',()=>{
  const d=data('2026-11-04T09:00Z','2026-11-04T10:00Z');d.blocks.push({...d.blocks[0]!,id:'two'});
  const events=planningCalendarEvents(d,['2026-11-04'],'Europe/Berlin');expect(new Set(events.map(calendarEventKey)).size).toBe(2);
});
it('ordnet Zeitgrenzen und die wiederholte Stunde nach echten Zeitpunkten zu',()=>{
  const d=data('2026-10-25T00:30Z','2026-10-25T01:30Z');const events=planningCalendarEvents(d,['2026-10-25'],'Europe/Berlin');
  expect(events).toHaveLength(1);expect(Date.parse(events[0]!.endTime!)-Date.parse(events[0]!.startTime!)).toBe(3600000);
  expect(planningCalendarEvents(d,['2026-10-26'],'Europe/Berlin')).toEqual([]);
});
