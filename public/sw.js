// Payback Plan service worker: offline shell plus Firebase Cloud Messaging.
// The Firebase web config arrives in the registration URL's query string (it is public by design).
const CACHE = 'payback-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon.svg'];
const cfg = Object.fromEntries(new URL(self.location.href).searchParams);

if (cfg.push === '1' && cfg.apiKey) {
  try {
    importScripts(
      'https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js',
      'https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging-compat.js'
    );
    firebase.initializeApp({ apiKey: cfg.apiKey, projectId: cfg.projectId, messagingSenderId: cfg.messagingSenderId, appId: cfg.appId });
    // Notification payloads are shown automatically while the app is in the background.
    firebase.messaging();
  } catch (e) {
    console.warn('messaging unavailable', e);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const isFont = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  if (!sameOrigin && !isFont) return; // Firestore, Auth and Functions handle their own offline behavior.
  if (sameOrigin && url.pathname.startsWith('/__/')) return; // Firebase Auth helper pages.

  if (req.mode === 'navigate') {
    // Network first so updates arrive quickly; fall back to the cached shell offline.
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('/', copy));
        return res;
      }).catch(() => caches.match('/'))
    );
    return;
  }
  // Hashed build assets, icons and fonts: cache first.
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok || res.type === 'opaque') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }))
  );
});

// Open the app on the screen the notification points to.
self.addEventListener('notificationclick', (event) => {
  const link = (event.notification.data && (event.notification.data.FCM_MSG?.data?.link || event.notification.data.link)) || '/';
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(link).catch(() => null); return c.focus(); }
      }
      return self.clients.openWindow(link);
    })
  );
});
