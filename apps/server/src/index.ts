import { trK } from './locale.js';
import { startPlanningWorker } from './planning/worker.js';
import { saveAllRooms } from './collab/rooms.js';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { createApp } from './app.js';
import { config } from './config.js';
import { runMigrations, sql, waitForDatabase } from './db/index.js';
import { startEventListener, startNotificationListener, startStructureListener } from './events.js';
import { ensureDataDir } from './storage.js';
import { startBackgroundJobs } from './mail.js';
import { wsHandlers } from './ws.js';
import { mobileHeaders } from './mobile.js';
import { announceSetup } from './setup.js';
import { reloadAuth } from './auth.js';
import { startWebhookWorker } from './webhooks.js';

async function main() {
  if (config.secretMissing) {
    console.warn(trK("WARNUNG: KABA_SECRET ist nicht gesetzt. Für den Betrieb unbedingt einen langen Zufallswert setzen."));
  }
  await waitForDatabase();
  await runMigrations();
  await ensureDataDir();
  // OIDC-Einstellungen aus dem Admin-Bereich übernehmen
  await reloadAuth().catch((e) => console.error(trK("OIDC-Einstellungen nicht lesbar"), e));
  await startEventListener();
  await startNotificationListener();
  await startStructureListener();
  startBackgroundJobs();
  startPlanningWorker();
  startWebhookWorker();
  await announceSetup();

  // WebSocket-Route liegt in einer äußeren App, damit sie vor dem SPA-Fallback greift
  const root = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app: root });
  root.get(
    '/api/ws',
    upgradeWebSocket(async (c) => wsHandlers((await mobileHeaders(c.req.raw.headers)) ?? c.req.raw.headers)),
  );
  root.route('/', createApp());

  const server = serve({ fetch: root.fetch, port: config.port, hostname: '0.0.0.0' }, (info) => {
    console.log(trK("KaBa {0} läuft auf Port {1} ({2})", config.version, info.port, config.publicUrl));
  });
  injectWebSocket(server);

  const shutdown = async () => {
    console.log(trK("Fahre herunter …"));
    server.close();
    // Gemeinsam bearbeitete Beschreibungen nicht verlieren
    await saveAllRooms().catch((err) => console.error(trK("Beschreibungen sichern"), err));
    await sql.end({ timeout: 5 });
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(trK("Start fehlgeschlagen"), err);
  process.exit(1);
});
