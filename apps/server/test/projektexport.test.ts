import { createHash } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { columns: { id: string; title: string }[]; cards: { id: string; title: string; version: number }[]; labels: { id: string; name: string }[] };

/** Read a stored (uncompressed) ZIP through its central directory */
function unzipStored(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.set(name, buf.subarray(start, start + size));
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

dbDescribe('Projekt-Export für Werft (kaba-project-export)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let viewer: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  const O = () => client(app, owner.cookie);
  const snap = async () => (await O().get<Snap>(`/api/boards/${boardId}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    viewer = await createUser('view@example.com', { name: 'Vera' });
    boardId = (await O().post<{ id: string }>('/api/boards', { title: 'Sommerfest 2027' })).data.id;
    await O().post(`/api/boards/${boardId}/members`, { email: 'view@example.com', role: 'viewer' });
    await O().post(`/api/boards/${boardId}/labels`, { name: 'Technik', color: 'green' });
    const s = await snap();
    const col = s.columns[0]!.id;
    const a = (await O().post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Bühne buchen' })).data.id;
    const b = (await O().post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: s.columns[1]!.id, title: 'Plakate drucken' })).data.id;
    const gone = (await O().post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Alte Idee' })).data.id;
    await O().patch(`/api/cards/${a}/labels`, { add: [s.labels.find((l) => l.name === 'Technik')!.id], remove: [] });
    await O().patch(`/api/cards/${a}/assignees`, { add: [owner.id], remove: [] });
    await O().post(`/api/cards/${a}/checklist`, { text: 'Angebot einholen' });
    await O().post(`/api/cards/${a}/comments`, { body: 'Ich frage beim Stadtwerk.' });
    await O().put(`/api/cards/${b}/dependencies`, { ids: [a] });
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF'))], 'Angebot.pdf', { type: 'application/pdf' }));
    expect((await app.request(`/api/cards/${a}/attachments`, { method: 'POST', body: fd, headers: { cookie: owner.cookie, origin: 'http://localhost:3999' } })).status).toBe(201);
    const v = (await snap()).cards.find((c) => c.id === b)!.version;
    await O().patch(`/api/cards/${b}`, { completed: true, expectedVersion: v });
    await O().del(`/api/cards/${gone}`);
  });

  it('liefert Manifest, Board und Dateien mit Prüfsummen; nur Bearbeitende', async () => {
    expect((await app.request(`/api/boards/${boardId}/export/project.zip`, { headers: { cookie: viewer.cookie } })).status).toBe(403);
    const r = await app.request(`/api/boards/${boardId}/export/project.zip`, { headers: { cookie: owner.cookie } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/zip');
    const zip = unzipStored(Buffer.from(await r.arrayBuffer()));
    const manifest = JSON.parse(zip.get('manifest.json')!.toString('utf8'));
    const board = JSON.parse(zip.get('board.json')!.toString('utf8'));
    expect(manifest).toMatchObject({ format: 'kaba-project-export', schemaVersion: 1, source: { app: 'kaba', boardId } });
    expect(manifest.counts).toMatchObject({ cards: 2, checklistItems: 1, comments: 1, files: 1, dependencies: 1 });
    expect(manifest.counts.archivedCards).toBeGreaterThanOrEqual(1);
    expect(manifest.excluded).toContain('rules');
    const [file] = manifest.files;
    expect(file).toMatchObject({ name: 'Angebot.pdf', mime: 'application/pdf' });
    const data = zip.get(`files/${file.sha256}`)!;
    expect(createHash('sha256').update(data).digest('hex')).toBe(file.sha256);
    expect(board.board.title).toBe('Sommerfest 2027');
    expect(board.columns.every((c: { meaning: string }) => ['open', 'active'].includes(c.meaning))).toBe(true);
    const buehne = board.cards.find((c: { title: string }) => c.title === 'Bühne buchen');
    const plakate = board.cards.find((c: { title: string }) => c.title === 'Plakate drucken');
    expect(board.cards.some((c: { title: string }) => c.title === 'Alte Idee')).toBe(false);
    expect(buehne.labelIds).toHaveLength(1);
    expect(buehne.checklist).toEqual([{ text: 'Angebot einholen', done: false }]);
    expect(buehne.comments[0]).toMatchObject({ format: 'text', body: 'Ich frage beim Stadtwerk.' });
    expect(buehne.fileIds).toEqual([file.id]);
    expect(plakate.dependsOn).toEqual([buehne.id]);
    expect(plakate.completedAt).not.toBeNull();
    const olga = board.people.find((p: { name: string }) => p.name === 'Olga');
    expect(olga.email).toBe('owner@example.com');
    expect(buehne.memberKeys).toContain(olga.key);
  });

  it('verändert das Board nicht und erzeugt je Export eine neue exportId', async () => {
    const before = await snap();
    const one = unzipStored(Buffer.from(await (await app.request(`/api/boards/${boardId}/export/project.zip`, { headers: { cookie: owner.cookie } })).arrayBuffer()));
    const two = unzipStored(Buffer.from(await (await app.request(`/api/boards/${boardId}/export/project.zip`, { headers: { cookie: owner.cookie } })).arrayBuffer()));
    expect(JSON.parse(one.get('manifest.json')!.toString()).exportId).not.toBe(JSON.parse(two.get('manifest.json')!.toString()).exportId);
    expect((await snap()).cards.map((c) => [c.id, c.version])).toEqual(before.cards.map((c) => [c.id, c.version]));
  });
});
