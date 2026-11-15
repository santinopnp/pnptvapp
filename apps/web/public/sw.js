// PNPtv! Service Worker — Push Notifications + Offline App Shell Cache

// CACHE_NAME is auto-bumped on every build by scripts/build-web.sh — never
// edit by hand. Contains a git short SHA so each deploy invalidates every
// previously-cached asset (image, font, app shell).
const CACHE_NAME = 'pnptv-20261113j';
const APP_SHELL = [
  '/Logo2-50.png',
  '/badge-diamond-v3.png',
  '/logo-login.png',
  '/logo-header.png',
  '/logo-nav.png',
  '/app-icon-192.png',
  '/app-icon-512.png',
];

// Install: pre-cache app shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

// Listen for skip-waiting message from the app
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// Activate: clean old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Fetch: network-first for API/navigation, cache-first for static assets
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip non-GET and cross-origin
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  // API calls: network only
  if (url.pathname.startsWith('/api/')) return;

  // Hashed assets (JS/CSS in /assets/): let the browser handle these directly.
  // Filenames are content-hashed and served with immutable cache headers, so
  // the HTTP cache already de-dupes them across sessions. Intercepting via SW
  // caused a "cross-world service worker resource mismatch" — link-rel-
  // modulepreload requests initiated by the parser weren't attributed back to
  // the SW-issued fetch(), so the browser discarded the preload and re-fetched
  // (doubling bandwidth on ~49 chunks per page load). Skip entirely.
  if (url.pathname.startsWith('/assets/')) return;

  // Other static assets (images, fonts): stale-while-revalidate. Return the
  // cached copy immediately for speed, then fetch in the background to
  // refresh the cache for the next request. A logo/theme PNG that changes
  // server-side reaches the user on the next page load — never pinned forever.
  if (url.pathname.match(/\.(png|jpg|jpeg|svg|webp|woff2?)$/)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request).then((resp) => {
          if (resp && resp.ok) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return resp;
        }).catch(() => cached);
        return cached || networkFetch;
      })
    );
    return;
  }

  // Navigation (HTML): always network, no cache (ensures fresh chunk references)
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request));
    return;
  }
});

// Push notifications
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { title: 'PNPtv!', body: event.data.text() || '' };
    }
  }
  const title = data.title || 'PNPtv!';
  const options = {
    body: data.body || '',
    icon: data.icon || '/app-icon-192.png',
    badge: '/badge-diamond-v3.png',
    tag: data.tag || undefined,
    renotify: !!data.tag,
    vibrate: [200, 100, 200],
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url || '/';

  // If the notification URL had ?update=1, the SW handles cache clearing here
  // and strips the param before navigating — avoids a blank-page flash in WebViews
  // where window.location.replace() after body-clear can fail silently.
  let isUpdate = false;
  let navUrl = rawUrl;
  let isExternal = false;
  try {
    const u = new URL(rawUrl, self.location.origin);
    // Always use the resolved absolute URL — relative paths passed to
    // clients.openWindow() produce malformed URLs (http:///path) in some
    // Android WebViews and older Chromium builds.
    navUrl = u.href;
    isExternal = u.origin !== self.location.origin;
    isUpdate = u.searchParams.get('update') === '1' || u.searchParams.get('reset') === '1';
    if (isUpdate) {
      u.searchParams.delete('update');
      u.searchParams.delete('reset');
      navUrl = u.toString();
    }
  } catch {
    navUrl = self.location.origin + '/';
  }

  // External URL (third-party checkout, etc.): always openWindow — client.navigate
  // is same-origin only and would no-op, leaving the user staring at PNPtv.
  if (isExternal) {
    event.waitUntil(clients.openWindow(navUrl));
    return;
  }

  // Always openWindow with the full navUrl. `client.navigate()` is unreliable
  // when the pathname is the same but only the query string changes (SPAs
  // don't always re-read ?offer= deeplink params), causing push CTAs to open
  // the generic page instead of the promo plan. openWindow forces a real
  // navigation so the SPA mounts fresh and picks up every query param.
  event.waitUntil(
    (isUpdate
      ? caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      : Promise.resolve()
    ).then(() => clients.openWindow(navUrl))
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.registration.pushManager.subscribe(event.oldSubscription.options)
      .then((newSub) => {
        const json = newSub.toJSON();
        return fetch('/api/webapp/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            endpoint: newSub.endpoint,
            keys: { auth: json.keys.auth, p256dh: json.keys.p256dh },
          }),
        });
      })
      .catch(() => {})
  );
});
