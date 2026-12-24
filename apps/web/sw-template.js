/* KaBa Service Worker – wird beim Build mit Version und Dateiliste befüllt */
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const CACHE = `kaba-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('kaba-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Neue Version erst nach Zustimmung aktivieren (kein Neuladen mitten in der Bearbeitung)
self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

/**
 * Seitenaufruf: Netzwerk zuerst, aber höchstens 2,5 s warten (0.106) – bei schlechtem Empfang startet KaBa sonst gefühlt
 * gar nicht. Danach die gespeicherte App-Hülle; ist inzwischen eine neue Version da, bietet die App sie wie immer an.
 */
async function appShell(req) {
  const net = fetch(req);
  const late = new Promise((resolve) => setTimeout(resolve, 2500)).then(() => caches.match('/index.html'));
  // Ohne gespeicherte Hülle bleibt nur das Warten auf das Netz
  return Promise.race([net, late.then((hit) => hit || net)]).catch(async () => (await caches.match('/index.html')) || Response.error());
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Öffentliche Formulare immer vom Server: Seine Kopfzeilen entscheiden, wer sie einbetten darf (0.108)
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/formular/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(appShell(req));
    return;
  }
  // Statische Dateien (mit Hash im Namen): Cache zuerst
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && url.pathname.startsWith('/assets/')) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});

/* ---------- Web-Push ---------- */

self.addEventListener('push', (event) => {
  let data = { title: 'KaBa', body: '', url: '/', tag: 'kaba' };
  try {
    data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag,
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: data.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      // Offenes KaBa-Fenster nutzen, sonst neues öffnen
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && 'focus' in w) {
          w.navigate?.(target);
          return w.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});

// Browser hat das Abo erneuert: neu beim Server anmelden
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const res = await fetch('/api/push/key', { credentials: 'include' });
      if (!res.ok) return;
      const { publicKey } = await res.json();
      const b64 = (publicKey + '='.repeat((4 - (publicKey.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
      const key = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch('/api/push/subscriptions', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });
    })(),
  );
});
