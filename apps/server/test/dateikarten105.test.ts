import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import { config } from '../src/config.js';

type Card = { id: string; title: string; columnId: string; position: string; cover: { type: string; url?: string } | null };
type Snap = { columns: { id: string; title: string }[]; cards: Card[] };

/** 0.105: Dateien in eine Spalte ziehen – je Datei eine Karte */
dbDescribe('Karte aus Datei (0.105)', () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let o: ReturnType<typeof client>;
  let cookies: { o: string; v: string; f: string };
  let board: string;
  let cols: { id: string; title: string }[];
  const snap = async () => (await o.get<Snap>(`/api/boards/${board}`)).data;
  const send = async (file: File | null, fields: Record<string, string> = {}, cookie = cookies.o) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ columnId: cols[0]!.id, ...fields })) fd.set(k, v);
    if (file) fd.set('file', file);
    const r = await app.request(`/api/boards/${board}/cards/from-file`, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    return { status: r.status, data: (await r.json()) as Card & { error?: string } };
  };
  const pdf = (name: string) => new File(['%PDF-1.4 test'], name, { type: 'application/pdf' });
  const stored = () => {
    const dir = path.join(config.dataDir, 'files', board);
    return existsSync(dir) ? readdirSync(dir).length : 0;
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const leser = await createUser('leser@example.com', { name: 'Lena' });
    const fremd = await createUser('fremd@example.com', { name: 'Fritz' });
    cookies = { o: owner.cookie, v: leser.cookie, f: fremd.cookie };
    o = client(app, owner.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Sommerfest' })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'leser@example.com', role: 'viewer' });
    cols = (await snap()).columns;
  });

  it('Titel aus dem Dateinamen, Datei hängt an, Reihenfolge unten angefügt', async () => {
    for (const n of ['Angebot Zelt.pdf', 'Rechnung Ton.pdf']) expect((await send(pdf(n))).status).toBe(201);
    const cards = (await snap()).cards.sort((a, b) => (a.position < b.position ? -1 : 1));
    expect(cards.map((c) => c.title)).toEqual(['Angebot Zelt', 'Rechnung Ton']);
    const detail = (await o.get<{ attachments: { filename: string }[] }>(`/api/cards/${cards[0]!.id}`)).data;
    expect(detail.attachments.map((a) => a.filename)).toEqual(['Angebot Zelt.pdf']);
  });

  it('Bild wird Titelbild', async () => {
    const png = await sharp({ create: { width: 60, height: 40, channels: 3, background: 'red' } }).png().toBuffer();
    const r = await send(new File([new Uint8Array(png)], 'Bühne.png', { type: 'image/png' }));
    expect(r.data.cover).toMatchObject({ type: 'image' });
  });

  it('Wiederholung mit derselben opId legt keine zweite Karte an', async () => {
    const f = { id: crypto.randomUUID(), opId: crypto.randomUUID() };
    const a = await send(pdf('Doppelt.pdf'), f);
    const b = await send(pdf('Doppelt.pdf'), f);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.data.id).toBe(a.data.id);
    expect((await snap()).cards.filter((c) => c.title === 'Doppelt')).toHaveLength(1);
  });

  it('Rechte, fremde Spalte und fehlende Datei: nichts bleibt zurück', async () => {
    const before = [(await snap()).cards.length, stored()];
    expect((await send(pdf('x.pdf'), {}, cookies.v)).status).toBe(403);
    expect((await send(pdf('x.pdf'), {}, cookies.f)).status).toBeGreaterThanOrEqual(403);
    const other = (await o.post<{ id: string }>('/api/boards', { title: 'Anderes' })).data.id;
    const foreign = (await o.get<Snap>(`/api/boards/${other}`)).data.columns[0]!.id;
    expect((await send(pdf('x.pdf'), { columnId: foreign })).status).toBe(400);
    expect((await send(null)).status).toBe(400);
    expect((await send(pdf('x.pdf'), { columnId: 'quatsch' })).status).toBe(400);
    expect([(await snap()).cards.length, stored()]).toEqual(before);
  });

  it('Verbindliche Spaltenregel: „Datei vorhanden“ ist erfüllt, andere halten Karte und Datei auf', async () => {
    const col = cols[1]!.id;
    const gate = (item: unknown) => ({ when: { op: 'all', items: [item] }, ownerOverride: false, message: null });
    expect((await o.patch(`/api/columns/${col}`, { entryGate: gate({ type: 'files', kind: 'any', includeComments: false, min: 1 }) })).status).toBeLessThan(300);
    expect((await send(pdf('Beleg.pdf'), { columnId: col })).status).toBe(201);
    expect((await o.patch(`/api/columns/${col}`, { entryGate: gate({ type: 'done', value: true }) })).status).toBeLessThan(300);
    const before = [(await snap()).cards.length, stored()];
    expect((await send(pdf('Zu früh.pdf'), { columnId: col })).status).toBe(422);
    expect([(await snap()).cards.length, stored()]).toEqual(before);
  });

  it('Rückgängig archiviert die angelegten Karten', async () => {
    const a = (await send(pdf('Weg.pdf'))).data;
    expect((await o.post<{ archived: number }>(`/api/boards/${board}/import/undo`, { cardIds: [a.id] })).data.archived).toBe(1);
    const [row] = await db.select().from(schema.card).where(eq(schema.card.id, a.id));
    expect(row!.archivedAt).not.toBeNull();
  });
});
