// Public application shell only. Never intercept sessions, APIs, or user media.
'use strict';
const cacheName = 'longnan-public-shell-v1';
function typeFor(url) {
  if (url.origin !== self.location.origin || url.search) return '';
  if (url.pathname === '/' || url.pathname === '/index.html') return 'text/html';
  if (/^\/css\/(?:style|v2-map)\.css$/.test(url.pathname)) return 'text/css';
  if (/^\/assets\/avatar\/alan-[a-z-]+\.png$/.test(url.pathname)) return 'image/png';
  if (url.pathname !== '/js/secrets.js' && /^\/js\/(?:vendor\/)?[\w.-]+\.js$/.test(url.pathname)) return 'javascript';
  return '';
}

async function save(cache, url, response) {
  const type = typeFor(url);
  if (!type || response.status !== 200 || response.redirected ||
      !(response.headers.get('content-type') || '').includes(type) ||
      /no-store|private/i.test(response.headers.get('cache-control') || '')) return;
  await cache.put(url.href, response);
}

self.addEventListener('install', event => {
  // Seed from this visit's HTTP cache after page load. The list follows index.html.
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName), home = new URL('/', self.location.origin);
    const options = { cache: 'force-cache', credentials: 'omit' };
    const response = await fetch(home, options);
    const html = await response.clone().text();
    await save(cache, home, response);
    const paths = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), match => new URL(match[1], home));
    await Promise.all(paths.filter(typeFor).map(async url => {
      try { await save(cache, url, await fetch(url, options)); } catch (_) { /* retry on next visit */ }
    }));
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (request.method !== 'GET' || !typeFor(url) || request.headers.has('authorization') || request.headers.has('range')) return;
  const cached = caches.open(cacheName).then(cache => cache.match(url.pathname === '/index.html' ? '/' : url.href)).catch(() => null);
  const network = fetch(request);
  event.waitUntil(network.then(response => {
    const copy = response.clone();
    return caches.open(cacheName).then(cache => save(cache, url, copy));
  }).catch(() => {}));
  // Prefer current code. On a stalled connection serve the local copy while
  // allowing the network response to refresh the cache for the next visit.
  event.respondWith((async () => {
    let timer;
    try {
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 4500); });
      const response = await Promise.race([network.catch(() => null), deadline]);
      if (response && response.status < 500) return response;
      return (await cached) || network;
    } finally { clearTimeout(timer); }
  })());
});
