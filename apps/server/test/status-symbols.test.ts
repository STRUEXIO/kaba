import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Status- und Bereichssymbole', () => {
  let api: ReturnType<typeof client>, foreign: ReturnType<typeof client>, bid:string, cid:string, team:string;
  beforeAll(async()=>{
    await resetDatabase(); const app=await makeApp();
    api=client(app,(await createUser('symbols-owner@example.com',{first:true})).cookie);
    foreign=client(app,(await createUser('symbols-outside@example.com')).cookie);
    bid=(await api.post<{id:string}>('/api/boards',{title:'Symbole'})).data.id;
    cid=(await api.post<{id:string}>(`/api/boards/${bid}/columns`,{title:'Prüfen'})).data.id;
    team=(await api.post<{id:string}>('/api/teams',{name:'Redaktion'})).data.id;
  });
  it('prüft Spaltenzugriff und Symbolkatalog und liefert Gestaltung im Abgleich',async()=>{
    expect((await foreign.patch(`/api/columns/${cid}`,{icon:'crown'})).status).toBe(404);
    expect((await api.patch(`/api/columns/${cid}`,{icon:'javascript:alert(1)'})).status).toBe(400);
    expect((await api.patch(`/api/columns/${cid}`,{icon:'crown',color:'#2563eb'})).data).toMatchObject({icon:'crown',color:'#2563eb'});
    expect((await api.patch(`/api/columns/${cid}`,{title:'Start'})).data).toMatchObject({icon:'crown'});
    expect((await api.patch(`/api/columns/${cid}`,{icon:null})).data).toMatchObject({icon:null});
  });
  it('liefert Bereichsgestaltung nur an berechtigte Mitglieder',async()=>{
    const area=(await api.post<{id:string}>(`/api/teams/${team}/areas`,{name:'Text',icon:'pencil',color:'#9333ea'})).data;
    expect((await foreign.patch(`/api/areas/${area.id}`,{icon:'star'})).status).toBe(404);
    const nav=(await api.get<{areas:{id:string;icon:string;color:string}[]}>('/api/nav')).data;
    expect(nav.areas.find(a=>a.id===area.id)).toMatchObject({icon:'pencil',color:'#9333ea'});
    expect((await api.patch(`/api/areas/${area.id}`,{icon:'https://example.org/icon.svg'})).status).toBe(400);
    expect((await api.patch(`/api/areas/${area.id}`,{icon:null,color:null})).status).toBe(200);
  });
});
