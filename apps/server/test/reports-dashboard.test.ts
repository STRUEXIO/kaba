import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Dashboard, DashboardDataResponse, ExportJob, ReportTemplate, WidgetData } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const { pdfAvailable, closeRenderer } = await import('../src/reports/render.js');
const hasTools = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const dir = mkdtempSync(join(tmpdir(), 'kaba-dash-pdf-'));

dbDescribe.skipIf(!(pdfAvailable() && hasTools))('Dashboardbericht und Berichtsvorlagen (0.39)', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let B: ReturnType<typeof client>;
  let X: ReturnType<typeof client>;
  let bCookie: string;
  let teamId: string;
  let boardId: string;
  let dash: Dashboard;
  let seq = 0;
  const rid = () => `dash_${Date.now()}_${++seq}`;
  const waitDone = async (who: ReturnType<typeof client>, id: string): Promise<ExportJob> => {
    for (let i = 0; i < 120; i++) {
      const j = (await who.get<ExportJob>(`/api/exports/${id}`)).data;
      if (!['queued', 'running'].includes(j.status)) return j;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('Zeitüberschreitung');
  };
  const pdfText = async (cookie: string, id: string, name: string) => {
    const res = await app.request(`/api/exports/${id}/download`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const f = join(dir, name);
    writeFileSync(f, Buffer.from(await res.arrayBuffer()));
    return execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' });
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const ben = await createUser('ben@example.com', { name: 'Ben' });
    const x = await createUser('x@example.com', { name: 'Xaver' });
    A = client(app, anna.cookie);
    B = client(app, ben.cookie);
    X = client(app, x.cookie);
    bCookie = ben.cookie;
    teamId = (await A.post<{ id: string }>('/api/teams', { name: 'Team Fest' })).data.id;
    await A.post(`/api/teams/${teamId}/invitations`, { email: 'ben@example.com', direct: true });
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Fest', teamId })).data.id;
    await A.post(`/api/boards/${boardId}/members`, { email: 'ben@example.com', role: 'viewer' });
    const cols = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns;
    for (let i = 0; i < 25; i++) {
      const c = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: cols[1]!.id, title: `Aufgabe ${i + 1}` })).data;
      if (i < 3) await A.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: c.version });
    }
    dash = (await A.post<Dashboard>('/api/dashboards', { template: 'team', teamId })).data;
  }, 120_000);
  afterAll(async () => closeRenderer());

  it('Bericht mit gewählten Bausteinen: gleiche Zahlen wie in der App, Diagramm mit Legende und Tabelle', async () => {
    const live = (await A.post<DashboardDataResponse>('/api/dashboard-data', { filter: dash.filter, widgets: dash.widgets })).data;
    const flowW = dash.widgets.find((w) => w.type === 'flow')!;
    const tasksW = dash.widgets.find((w) => w.type === 'tasks')!;
    const flow = live.results.find((r) => r.id === flowW.id) as { data: Extract<WidgetData, { type: 'flow' }> };
    const r = await A.post<ExportJob>('/api/exports', { kind: 'dashboard', requestId: rid(), dashboardId: dash.id, widgetIds: [flowW.id, tasksW.id], fullLists: false });
    expect(r.status, JSON.stringify(r.data)).toBe(202);
    const j = await waitDone(A, r.data.id);
    expect(j.status, j.error ?? '').toBe('done');
    const text = await pdfText((await createCookie('anna')) ?? '', j.id, 'dash.pdf');
    expect(text).toContain('Teamsteuerung');
    expect(text).toContain('Teamübersicht · 2 Bausteine');
    expect(text.indexOf('Ablauf')).toBeLessThan(text.indexOf('Ohne Zuständige')); // gewählte Reihenfolge
    expect(text).toMatch(new RegExp(`\\b${flow.data.completed}\\b[\\s\\S]{0,200}Erledigt`));
    expect(text).toContain('Legende');
    expect(text).toContain('Woche ab');
    expect(text).not.toContain('Fristen'); // nicht gewählter Baustein fehlt
    // Vollständige Listen: alle 22 offenen Aufgaben
    const r2 = await A.post<ExportJob>('/api/exports', { kind: 'dashboard', requestId: rid(), dashboardId: dash.id, widgetIds: [tasksW.id], fullLists: true });
    const j2 = await waitDone(A, r2.data.id);
    const t2 = await pdfText((await createCookie('anna')) ?? '', j2.id, 'dash2.pdf');
    for (let i = 4; i <= 25; i++) expect(t2).toContain(`Aufgabe ${i}`);
  }, 120_000);

  it('Teammitglied exportiert die Teamübersicht mit eigenen Rechten; Austritt sperrt den Download; Fremde nichts', async () => {
    expect((await X.post('/api/exports', { kind: 'dashboard', requestId: rid(), dashboardId: dash.id, widgetIds: [dash.widgets[0]!.id] })).status).toBe(404);
    const r = await B.post<ExportJob>('/api/exports', { kind: 'dashboard', requestId: rid(), dashboardId: dash.id, widgetIds: [dash.widgets[0]!.id] });
    expect(r.status).toBe(202);
    const j = await waitDone(B, r.data.id);
    expect(j.status).toBe('done');
    const members = (await A.get<{ members: { id: string; email: string }[] }>(`/api/teams/${teamId}`)).data.members;
    const benId = members.find((m) => m.email === 'ben@example.com')!.id;
    expect((await A.del(`/api/teams/${teamId}/members/${benId}`, {})).status).toBeLessThan(300);
    expect((await B.get<ExportJob>(`/api/exports/${j.id}`)).data.blocked).toBeTruthy();
    expect((await app.request(`/api/exports/${j.id}/download`, { headers: { cookie: bCookie } })).status).toBe(403);
  }, 120_000);

  it('Persönliche Berichtsvorlagen: nur eigene, nur für sichtbare Ziele, ungültige Optionen abgelehnt', async () => {
    const cfg = { format: 'pdf', scope: 'filtered', filter: { due: ['week'] }, includeArchived: false, fields: ['title', 'due'], layout: 'table', landscape: false, groupBy: 'column', summary: true, options: { checklist: true, dependencies: true, images: false, attachments: true, comments: false }, branding: true };
    const t = await A.post<ReportTemplate>('/api/report-templates', { kind: 'board', name: 'Diese Woche', targetId: boardId, config: cfg });
    expect(t.status).toBe(201);
    expect((await X.post('/api/report-templates', { kind: 'board', name: 'x', targetId: boardId, config: cfg })).status).toBe(404);
    expect((await A.post('/api/report-templates', { kind: 'board', name: 'x', targetId: boardId, config: { ...cfg, layout: 'poster' } })).status).toBe(400);
    const d = await A.post<ReportTemplate>('/api/report-templates', { kind: 'dashboard', name: 'Monatsbericht', targetId: dash.id, config: { widgetIds: [dash.widgets[0]!.id], fullLists: true, branding: false } });
    expect(d.status).toBe(201);
    const list = (await A.get<ReportTemplate[]>(`/api/report-templates?boardId=${boardId}`)).data;
    expect(list.map((x) => x.name)).toEqual(['Diese Woche']);
    expect((list[0]!.config as { filter: { due: string[] } }).filter.due).toEqual(['week']);
    expect((await X.get(`/api/report-templates?boardId=${boardId}`)).status).toBe(404);
    expect((await X.del(`/api/report-templates/${t.data.id}`)).status).toBe(404);
    expect((await A.del(`/api/report-templates/${t.data.id}`)).status).toBe(204);
  });

  // Anna-Cookie erneut holen (einfacher als ihn durchzureichen)
  async function createCookie(_who: 'anna'): Promise<string> {
    const res = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3999' },
      body: JSON.stringify({ email: 'anna@example.com', password: 'geheim1234' }),
    });
    return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  }
});
