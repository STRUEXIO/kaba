import { trK } from './locale.js';
import { planning } from './planning/routes.js';
import { icalPublic, integrations } from './routes/integrations.js';
import { sharePublic, shareLinks } from './routes/share.js';
import { imports } from './routes/import.js';
import { Hono } from 'hono';
import { registrationNotice } from './registrationNotice.js';
import { HTTPException } from 'hono/http-exception';
import { embedOriginsOf } from './forms.js';
import { secureHeaders } from 'hono/secure-headers';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { type AppEnv } from './access.js';
import { identityAuthHandler, auth } from './auth.js';
import { config } from './config.js';
import { trustedRequestOrigin } from './request-origin.js';
import { sql } from './db/index.js';
import { boards } from './routes/boards.js';
import { invites } from './routes/invites.js';
import { teamInvites, teams } from './routes/teams.js';
import { structure } from './routes/structure.js';
import { reminders } from './routes/reminders.js';
import { cards } from './routes/cards.js';
import { cardSearch } from './routes/cardSearch.js';
import { series } from './routes/series.js';
import { collab } from './routes/collab.js';
import { admin, loginOptions } from './routes/admin.js';
import { time } from './routes/time.js';
import { views } from './routes/views.js';
import { push } from './routes/push.js';
import { metrics } from './routes/metrics.js';
import { automate } from './routes/automate.js';
import { forms } from './routes/forms.js';
import { publicForms } from './routes/publicForms.js';
import { branding, brandingPublic } from './routes/branding.js';
import { exportsRoutes } from './routes/exports.js';
import { people } from './routes/people.js';
import { dashboards } from './routes/dashboards.js';
import { reports } from './routes/reports.js';
import { media } from './routes/media.js';
import { library } from './routes/library.js';
import { context } from './routes/context.js';
import { participants } from './routes/participants.js';
import { mobile, mobilePublic } from './routes/mobile.js';
import { mobileHeaders } from './mobile.js';
import { resolveInstance } from './branding.js';
import { getGeneral, smtpView } from './settings.js';
import { needsSetup, runSetup, SetupError } from './setup.js';
import { z } from 'zod';
import { pgCode } from './db/index.js';

import { requestLanguage, languageFor } from './language.js';

export function createApp() {
  const app = new Hono<AppEnv>();
  app.use('*', (c, next) => requestLanguage.run(languageFor(c.req.raw.headers), next));
  app.use('/api/*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('cookie') && !trustedRequestOrigin(c.req.raw.headers)) {
      return c.json({ error: trK("Anfrage von fremder Seite abgelehnt.") }, 403);
    }
    await next();
  });

  // 0.108: Öffentliche Formulare dürfen auf eingetragenen Webseiten im iframe stehen. Muss vor secureHeaders eingehängt
  // sein, damit es dessen fertige Kopfzeilen anpasst; alle anderen Seiten bleiben gesperrt (X-Frame-Options).
  app.use('/formular/:token', async (c, next) => {
    // Vor next() lesen – danach steht Hono auf einer anderen Route, und der Parameter ist leer
    const token = c.req.param('token');
    await next();
    if (c.req.method !== 'GET') return;
    const origins = await embedOriginsOf(token);
    const csp = c.res.headers.get('content-security-policy');
    if (!origins.length || !csp) return;
    c.res.headers.set('content-security-policy', `${csp.replace(/;?\s*$/, '')}; frame-ancestors 'self' ${origins.join(' ')}`);
    c.res.headers.delete('x-frame-options');
  });

  app.use(
    '*',
    secureHeaders({
      crossOriginResourcePolicy: 'same-origin',
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
      },
    }),
  );

  // KaBa-App: Bearer-Token → Sitzungscookie, bevor irgendeine Route die Sitzung prüft (src/mobile.ts)
  app.use('/api/*', async (c, next) => {
    const h = await mobileHeaders(c.req.raw.headers);
    if (h) c.req.raw = new Request(c.req.raw, { headers: h });
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      // Zusätzliche Angaben für die Oberfläche (z. B. betroffene Boards) kommen über `cause`
      const details = err.cause && typeof err.cause === 'object' && !(err.cause instanceof Error) ? { details: err.cause } : {};
      return c.json({ error: err.message || trK("Fehler"), ...details }, err.status);
    }
    // Prüfbericht 0.63: nachvollziehbar protokollieren – Anfrage-ID, Route, Datenbankcode; die ID auch an den Browser
    const requestId = crypto.randomUUID().slice(0, 8);
    const code = pgCode(err);
    console.error(`[${requestId}] ${c.req.method} ${c.req.path}${code ? ` (DB ${code})` : ''}`, err);
    const transient = code === '40P01' || code === '40001';
    return c.json(
      { error: transient ? trK("Gleichzeitige Änderung – bitte noch einmal versuchen.") : trK("Interner Fehler (Nr. {0})", requestId), requestId },
      transient ? 409 : 500,
    );
  });

  app.get('/api/health', async (c) => {
    await sql`select 1`;
    return c.json({ ok: true, version: config.version });
  });

  // Öffentlich (auch vor dem Login): steuert z. B. „Registrieren“ und „Passwort vergessen“
  app.get('/api/config', async (c) => {
    const g = await getGeneral();
    const smtp = await smtpView();
    return c.json({
      instanceName: g.instanceName,
      signup: g.signup,
      mailEnabled: smtp.enabled && !!smtp.host,
      version: config.version,
      maxUploadMb: Math.round(config.maxUploadBytes / 1048576),
      needsSetup: await needsSetup(),
      login: await loginOptions(),
      // Nur das Installationsbranding – Team- und Boardwerte erst im autorisierten Kontext (T06)
      branding: await resolveInstance(),
    });
  });

  // Ersteinrichtung: Admin-Konto nur mit Einrichtungsschlüssel
  const setupBody = z.object({
    key: z.string().min(1).max(200),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(200),
    password: z.string().min(8).max(200),
  });
  app.post('/api/setup', async (c) => {
    const parsed = setupBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: trK("Bitte alle Felder ausfüllen (Passwort mindestens 8 Zeichen).") }, 400);
    const { key, name, email, password } = parsed.data;
    try {
      return await runSetup(key, email, () =>
        auth.api.signUpEmail({ body: { name, email, password }, headers: c.req.raw.headers, asResponse: true }),
      );
    } catch (err) {
      if (err instanceof SetupError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    // Gäste entstehen nur über /api/share/:token/join; Gastkonten werden nie gelöscht (Zuordnung von Beiträgen)
    if (/\/api\/auth\/(sign-in\/anonymous|delete-anonymous-user)\b/.test(c.req.path)) return c.json({ error: trK("Nicht gefunden") }, 404);
    // Gäste bekommen keine Passkeys und verknüpfen keine Konten (Zugang hängt am Gastlink)
    if (/\/api\/auth\/(passkey\/(?:generate-register-options|verify-registration|delete-passkey|update-passkey)|link-social)\b/.test(c.req.path)) {
      const s = await auth.api.getSession({ headers: c.req.raw.headers });
      if ((s?.user as { isAnonymous?: boolean } | undefined)?.isAnonymous) return c.json({ error: trK("Als Gast ist das nicht möglich.") }, 403);
    }
    // Für das Rate-Limit von Better Auth die Client-Adresse mitgeben (ohne Reverse-Proxy)
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const ip = incoming?.socket?.remoteAddress;
    let res: Response;
    if (!ip) res = await identityAuthHandler(c.req.raw);
    else {
      const headers = new Headers(c.req.raw.headers);
      headers.set('x-kaba-client-ip', ip);
      res = await identityAuthHandler(new Request(c.req.raw, { headers }));
    }
    if (c.req.path === '/api/auth/sign-up/email' && c.req.method === 'POST') await registrationNotice(res);
    // Fehler beim Rückruf vom Anmeldedienst nicht als JSON-Seite zeigen, sondern auf der Anmeldeseite
    if (c.req.path.startsWith('/api/auth/callback/') && res.status >= 400) {
      const body = (await res.json().catch(() => null)) as { message?: string; code?: string } | null;
      const code = /^oidc_[a-z_]+$/.test(body?.message ?? '') ? body!.message! : 'oidc_failed';
      return c.redirect(`/?login_error=${code}`, 302);
    }
    return res;
  });


  app.route('/api', invites); // öffentlich (vor den Routen mit Anmeldepflicht)
  app.route('/api', teamInvites); // Teameinladungen (öffentlich bzw. eigene Anmeldeprüfung)
  app.route('/api', icalPublic); // öffentlich, Token im Pfad
  app.route('/api', sharePublic); // Gastlinks (öffentlich)
  app.route('/api', publicForms); // Öffentliche Formulare (ohne Anmeldung)
  app.route('/api', brandingPublic); // Markenbilder (Installation öffentlich, sonst eigene Prüfung)
  app.route('/api', mobilePublic); // KaBa-App: Erkennung und Anmeldung (öffentlich)
  app.route('/api', boards);
  app.route('/api', cards);
  app.route('/api', cardSearch);
  // 0.89: vor `dashboards` einhängen – dessen `.use(noGuests)` gilt für alle später eingehängten /api-Routen
  app.route('/api', context);
  app.route('/api', participants);
  app.route('/api', series);
  app.route('/api', forms);
  app.route('/api', collab);
  app.route('/api', admin);
  app.route('/api', time);
  app.route('/api', views);
  app.route('/api', push);
  app.route('/api', metrics);
  app.route('/api', automate);
  app.route('/api', integrations);
  app.route('/api', shareLinks);
  app.route('/api', imports);
  app.route('/api', teams);
  app.route('/api', structure);
  app.route('/api', reminders);
  app.route('/api', branding);
  app.route('/api', exportsRoutes);
  app.route('/api', people);
  app.route('/api', dashboards);
  app.route('/api', planning);
  app.route('/api', reports);
  app.route('/api', media);
  app.route('/api', library);
  app.route('/api', mobile);

  app.all('/api/*', (c) => c.json({ error: trK("Nicht gefunden") }, 404));

  // Frontend (Vite-Build) ausliefern, SPA-Fallback auf index.html
  const indexFile = path.join(config.publicDir, 'index.html');
  if (existsSync(indexFile)) {
    const indexHtml = readFileSync(indexFile, 'utf8');
    app.use(
      '/assets/*',
      serveStatic({
        root: path.relative(process.cwd(), config.publicDir),
        precompressed: true,
        onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable'),
      }),
    );
    app.use(
      '*',
      serveStatic({
        root: path.relative(process.cwd(), config.publicDir),
        precompressed: true,
        onFound: (p, c) => {
          // 0.106: auch index.html – sonst schätzt der Browser eine Haltbarkeit und lädt nach einem Update die alte Hülle.
          // `p` ist der Pfad der Quelldatei, ggf. mit .br/.gz
          if (/(sw\.js|\.webmanifest|index\.html)(\.br|\.gz)?$/.test(p)) c.header('Cache-Control', 'no-cache');
        },
      }),
    );
    app.get('*', (c) => {
      c.header('Cache-Control', 'no-cache');
      return c.html(indexHtml);
    });
  }

  return app;
}
