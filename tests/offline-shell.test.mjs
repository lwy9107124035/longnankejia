import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const origin = 'https://codex.longnankejia-dev.pages.dev';
const read = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function worker() {
  const listeners = {}, cache = new Map();
  const sandbox = {
    URL, setTimeout, clearTimeout,
    self: { location: new URL(origin), addEventListener: (name, fn) => { listeners[name] = fn; } },
    caches: { open: async () => ({ put: (key, value) => cache.set(key, value), match: key => cache.get(new URL(key, origin).href)?.clone() }) },
    fetch: async url => new Response(url.pathname === '/' ? read('index.html') : url.pathname, {
      headers: { 'content-type': url.pathname === '/' ? 'text/html' : url.pathname.endsWith('.css') ? 'text/css' :
        url.pathname.endsWith('.png') ? 'image/png' : 'application/javascript' }
    })
  };
  vm.createContext(sandbox);
  vm.runInContext(read('js/offline/worker.js'), sandbox);
  return { sandbox, listeners, cache };
}

test('only the public application shell is available offline, and fresh responses win', async () => {
  const { sandbox, listeners, cache } = worker();
  let work;
  const waitUntil = promise => { work = promise; };
  listeners.install({ waitUntil }); await work;
  assert.match(read('_headers'), /\/js\/offline\/worker\.js\s+Service-Worker-Allowed: \//);
  assert.ok(cache.has(origin + '/') && cache.has(origin + '/js/app.js') && cache.has(origin + '/js/knowledge-base.js'));
  assert.ok([...cache.keys()].every(key => !/secrets|\/api\/|\?/.test(key)));
  const readRequest = async (target, options) => {
    let promise;
    listeners.fetch({ waitUntil, request: new Request(new URL(target, origin), options), respondWith: result => { promise = result; } });
    await work; return promise;
  };
  for (const path of ['/api/admin/sync', '/api/ai/chat/completions', '/api/media/a', '/js/secrets.js', '/?token=private',
    '/js/app.js?session=x', 'https://example.org/js/app.js', '/js/offline/worker.js']) assert.equal(await readRequest(path), undefined);
  assert.equal(await readRequest('/', { headers: { Authorization: 'Bearer synthetic' } }), undefined);
  assert.equal(await readRequest('/', { method: 'POST' }), undefined);
  sandbox.fetch = async () => { throw new TypeError('offline'); };
  assert.match(await (await readRequest('/')).text(), /startupHelp/);
  assert.equal(await (await readRequest('/js/app.js')).text(), '/js/app.js');
  sandbox.fetch = async () => new Response('latest', { headers: { 'Content-Type': 'text/javascript' } });
  assert.equal(await (await readRequest('/js/app.js')).text(), 'latest');
  sandbox.fetch = async () => new Response('busy', { status: 503 });
  assert.equal(await (await readRequest('/js/app.js')).text(), 'latest');
  sandbox.fetch = async () => new Response('private', { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/javascript' } });
  assert.equal(await (await readRequest('/js/app.js')).text(), 'private');
  assert.equal(await cache.get(origin + '/js/app.js').text(), 'latest');
});
