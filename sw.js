// Service Worker: hält die App auf dem Handy bereit, damit sie auch ohne Internet startet.
// Bei jeder neuen Version der App hier die Nummer erhöhen.
const VERSION = 'fg-1';
const DATEIEN = [
  './',
  'index.html',
  'app.css',
  'app.js',
  'config.js',
  'manifest.webmanifest',
  'fonts/nunito-latin.woff2',
  'fonts/oregano-latin.woff2',
  'icons/logo-fuesse.png',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(DATEIEN)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Google (Schnittstelle, Drive) nie zwischenspeichern
  if (url.pathname.endsWith('/config.js')) {
    // Die Adresse soll sich ändern lassen, ohne die Version zu erhöhen: erst Netz, dann Speicher
    // Bei schlechtem Empfang nach 3 Sekunden die gespeicherte Fassung nehmen
    const netz = fetch(req).then((antwort) => {
      if (!antwort.ok) throw new Error('HTTP ' + antwort.status);
      const kopie = antwort.clone();
      caches.open(VERSION).then((c) => c.put('config.js', kopie));
      return antwort;
    });
    const warten = new Promise((ok) => setTimeout(ok, 3000)).then(() => caches.match('config.js'));
    e.respondWith(
      Promise.race([netz, warten]).then((r) => r || netz).catch(() => caches.match('config.js'))
    );
    return;
  }
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((treffer) => {
      if (treffer) return treffer;
      return fetch(req).catch(() => (req.mode === 'navigate' ? caches.match('index.html') : Response.error()));
    })
  );
});
