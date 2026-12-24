import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import { parseCsvImport } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

const fx = (n: string) => readFileSync(new URL(`../../../packages/shared/src/fixtures/${n}`, import.meta.url), 'utf8');
type Snap = { cards: { id: string; title: string; dependsOn: string[]; checklistTotal: number; completedAt: string | null }[] };

/** 0.71: Asana- und Jira-Export über den Tabellen-Import */
dbDescribe('Import aus Asana und Jira (0.71)', () => {
  let o: ReturnType<typeof client>;
  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
  });

  it('Asana: Abhängigkeiten werden verknüpft, Unteraufgaben sind Checkliste, Herkunft im Verlauf', async () => {
    const { plan } = parseCsvImport(fx('asana-export.csv'), new Date('2026-10-23T10:00:00'));
    const r = await o.post<{ boardId: string }>('/api/import/plan', { plan, title: 'Herbstkampagne', source: 'asana' });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const snap = (await o.get<Snap>(`/api/boards/${r.data.boardId}`)).data;
    const id = (t: string) => snap.cards.find((c) => c.title === t)!;
    expect(id('Plakat gestalten').dependsOn).toEqual([id('Konzept Herbstkampagne').id]);
    expect(id('Druck beauftragen').dependsOn).toEqual([id('Plakat gestalten').id]);
    expect(id('Konzept Herbstkampagne').checklistTotal).toBe(1);
    expect(id('Rückblick Sommer').completedAt).not.toBeNull();
    const act = await o.get<unknown>(`/api/cards/${id('Plakat gestalten').id}/activity`);
    expect(JSON.stringify(act.data)).toContain('Asana');
  });

  it('Kreise und unbekannte Karten werden nicht verknüpft', async () => {
    const plan = {
      title: 'Kreis',
      columns: [{ key: 'c0', title: 'Offen' }],
      labels: [],
      cards: [
        { key: 'k0', columnKey: 'c0', title: 'A', dependsOn: ['k1'] },
        { key: 'k1', columnKey: 'c0', title: 'B', dependsOn: ['k2'] },
        { key: 'k2', columnKey: 'c0', title: 'C', dependsOn: ['k0', 'k9', 'k2'] },
      ],
    };
    const r = await o.post<{ boardId: string }>('/api/import/plan', { plan, title: 'Kreis', source: 'jira' });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const snap = (await o.get<Snap>(`/api/boards/${r.data.boardId}`)).data;
    const total = snap.cards.reduce((n, c) => n + c.dependsOn.length, 0);
    expect(total).toBe(2); // A→B, B→C; C→A würde den Kreis schließen
    expect(snap.cards.find((c) => c.title === 'C')!.dependsOn).toEqual([]);
  });

  it('0.72: Todoist und TickTick', async () => {
    for (const [file, source, title] of [['todoist-export.csv', 'todoist', 'Raum buchen'], ['ticktick-backup.csv', 'ticktick', 'Getränke bestellen']] as const) {
      const { plan } = parseCsvImport(fx(file), new Date('2026-10-23T10:00:00'));
      const r = await o.post<{ boardId: string }>('/api/import/plan', { plan, title: source, source });
      expect(r.status, JSON.stringify(r.data)).toBe(201);
      const snap = (await o.get<Snap>(`/api/boards/${r.data.boardId}`)).data;
      const card = snap.cards.find((c) => c.title === title)!;
      expect(card.checklistTotal).toBeGreaterThanOrEqual(2);
      const act = await o.get<unknown>(`/api/cards/${card.id}/activity`);
      expect(JSON.stringify(act.data)).toContain(source === 'todoist' ? 'Todoist' : 'TickTick');
    }
  });
});
