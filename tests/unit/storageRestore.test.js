import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, jest, test } from '@jest/globals';
import { newContextRestoringStorage } from '../../lib/storage-restore.js';

// Playwright's own wording: setStorageState rewrites whatever the restore navigation threw.
function restoreError(cause, navigated) {
  const calls = navigated.map((o) => `  - navigating to "${o}", waiting until "load"`).join('\n');
  return new Error(`browser.newContext: Error setting storage state:\n${cause}\nCall log:\n${calls}\n`);
}

// The page-side writer runs against this origin's localStorage.
function runInOrigin(fn, arg, entries) {
  const store = new Map();
  const localStorage = {
    clear: () => store.clear(),
    setItem: (name, value) => store.set(name, String(value)),
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true, writable: true });
  try {
    for (const [name, value] of entries || []) store.set(name, value);
    fn(arg);
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
  return [...store].map(([name, value]) => ({ name, value }));
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const CLOSED = 'Target page, context or browser has been closed';

// A browser with uBlock Origin on: its EasyList blocks html-load.com as a document, so a stubbed navigation to that
// origin is cancelled (NS_ERROR_ABORT). The cancelled tab is then sent to uBO's block page, which aborts the next
// navigation in that tab instead (NS_BINDING_ABORTED). Playwright's own restore (storageState origins passed to
// newContext) visits every origin on one hidden page and fails the whole newContext on the first failure.
// An origin in `restricted` (a port the browser refuses) fails too, but only after its error page has committed: as
// in Playwright, that origin then joins the context's visited origins, and storageState() fails navigating back there.
// onGoto(origin) lets a test hold a restore navigation; context.close() fails every navigation still in flight.
function fakeBrowser(blocked, { redirects = {}, restricted = [], onGoto = tick } = {}) {
  const contexts = [];
  const browser = {
    contexts,
    newContext: jest.fn(async (options = {}) => {
      const state = options.storageState;
      if (state) {
        const origins = (typeof state === 'string' ? JSON.parse(await fs.readFile(state, 'utf8')) : state).origins || [];
        const hit = origins.findIndex((o) => blocked.includes(o.origin));
        if (hit >= 0) {
          const navigated = origins.slice(0, Math.min(hit + 2, origins.length)).map((o) => o.origin);
          throw restoreError('NS_BINDING_ABORTED', navigated);
        }
      }
      const storage = new Map();
      // Playwright's server-side record of the origins the context's frames committed (BrowserContext._origins).
      const visited = new Set();
      const allPages = [];
      const routes = [];
      const initScripts = [];
      const listeners = new Map();
      let closed = false;
      let failInFlight;
      const closedSignal = new Promise((_, reject) => { failInFlight = reject; });
      closedSignal.catch(() => {});
      const context = {
        options,
        storage,
        visited,
        allPages,
        routes,
        initScripts,
        _connection: { toImpl: (target) => (target === context ? { _origins: visited } : undefined) },
        pages: () => allPages.filter((p) => !p.closed),
        route: jest.fn(async (url, handler) => { routes.push({ url, handler }); }),
        unroute: jest.fn(async (url, handler) => {
          const i = routes.findIndex((r) => r.url === url && r.handler === handler);
          if (i >= 0) routes.splice(i, 1);
        }),
        addInitScript: jest.fn(async (source) => {
          const script = { source, dispose: jest.fn(async () => { script.disposed = true; }) };
          initScripts.push(script);
          return script;
        }),
        on: jest.fn((event, cb) => { listeners.set(event, [...(listeners.get(event) || []), cb]); }),
        off: jest.fn((event, cb) => { listeners.set(event, (listeners.get(event) || []).filter((l) => l !== cb)); }),
        listenerCount: (event) => (listeners.get(event) || []).length,
        emit: (event, arg) => { for (const cb of listeners.get(event) || []) cb(arg); },
        closeCount: 0,
        exports: 0,
        close: jest.fn(async () => {
          context.closeCount += 1;
          closed = true;
          failInFlight(new Error('page.goto: ' + CLOSED));
          for (const page of allPages) page.closed = true;
          for (const cb of listeners.get('close') || []) cb();
        }),
        storageState: jest.fn(async () => {
          context.exports += 1;
          for (const origin of visited) {
            if (restricted.includes(origin)) throw new Error('browserContext.storageState: Navigation to "' + origin + '" is interrupted');
          }
          const saved = [...visited].filter((o) => storage.get(o)?.length).map((origin) => ({ origin, localStorage: storage.get(origin) }));
          return { cookies: state && typeof state === 'object' ? state.cookies : [], origins: saved };
        }),
        newPage: jest.fn(async () => {
          if (closed) throw new Error('browserContext.newPage: ' + CLOSED);
          let url = 'about:blank';
          let onBlockPage = false;
          const pageListeners = new Map();
          const frame = {};
          const page = {
            closed: false,
            route: jest.fn(async () => {}),
            on: jest.fn((event, cb) => { pageListeners.set(event, [...(pageListeners.get(event) || []), cb]); }),
            emit: (event, arg) => { for (const cb of pageListeners.get(event) || []) cb(arg); },
            mainFrame: () => frame,
            goto: jest.fn(async (target) => {
              const origin = new URL(target).origin;
              await Promise.race([onGoto(origin), closedSignal]);
              if (onBlockPage) {
                onBlockPage = false;
                throw new Error('page.goto: NS_BINDING_ABORTED');
              }
              if (blocked.includes(origin)) {
                onBlockPage = true;
                throw new Error('page.goto: NS_ERROR_ABORT');
              }
              if (restricted.includes(origin)) {
                visited.add(origin);
                url = new URL(target).href;
                throw new Error('page.goto: NS_ERROR_PORT_ACCESS_NOT_ALLOWED');
              }
              url = redirects[origin] || new URL(target).href;
              visited.add(new URL(url).origin);
            }),
            url: () => url,
            evaluate: jest.fn(async (fn, arg) => {
              if (closed) throw new Error('page.evaluate: ' + CLOSED);
              const origin = new URL(url).origin;
              storage.set(origin, runInOrigin(fn, arg, storage.get(origin)?.map((e) => [e.name, e.value])));
            }),
            close: jest.fn(async () => { page.closed = true; }),
          };
          allPages.push(page);
          for (const cb of listeners.get('page') || []) cb(page);
          return page;
        }),
      };
      contexts.push(context);
      return context;
    }),
  };
  return browser;
}

// A request from one of the context's own pages, through the routes camofox installed on the context. Resolves with
// what the route did and, for a request let through, the origin's localStorage at that moment: what the page saw.
async function request(context, url, resourceType = 'document') {
  const origin = new URL(url).origin;
  const outcome = { action: 'none', saw: undefined };
  const route = {
    request: () => ({ url: () => url, resourceType: () => resourceType }),
    fallback: jest.fn(async () => { outcome.action = 'fallback'; outcome.saw = context.storage.get(origin); }),
    continue: jest.fn(async () => { outcome.action = 'continue'; }),
    fulfill: jest.fn(async (reply) => { outcome.action = 'fulfill'; outcome.reply = reply; outcome.saw = context.storage.get(origin); }),
    abort: jest.fn(async () => { outcome.action = 'abort'; }),
  };
  const matching = context.routes.filter((r) => (typeof r.url === 'function' ? r.url(new URL(url)) : true));
  if (!matching.length) return { action: 'network', saw: context.storage.get(origin) };
  await matching[0].handler(route);
  return outcome;
}

// An HTTP redirect hop to url, as the context's request event gives it.
const hop = (url) => ({ resourceType: () => 'document', redirectedFrom: () => ({}), url: () => url });

// A real page of the context commits a document at url (in a subframe when asked), having written entries to that
// origin's localStorage on its first script; Playwright records the origin as visited.
async function liveCommit(context, url, entries, { subframe = false } = {}) {
  let page = context.pages().find((p) => p.live);
  if (!page) {
    page = await context.newPage();
    page.live = true;
  }
  if (url.startsWith('http')) {
    const origin = new URL(url).origin;
    if (entries) context.storage.set(origin, entries);
    context.visited.add(origin);
  }
  const frame = subframe ? { url: () => url } : Object.assign(page.mainFrame(), { url: () => url });
  page.emit('framenavigated', frame);
}

// Resolves when the background restore has finished: the routes it installed are gone.
async function backgroundDone(context) {
  for (let i = 0; i < 1000 && context.routes.length; i++) await tick();
  await tick();
}

const cookies = [{ name: 'sid', value: 'secret', domain: 'example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }];
const origins = ['https://example.com', 'https://7.html-load.com', 'https://www.wikipedia.org', 'https://6.stg.html-load.com', 'https://example.org']
  .map((origin, i) => ({ origin, localStorage: [{ name: 'k', value: 'v' + i }, { name: 'n', value: String(i) }] }));
const blocked = ['https://7.html-load.com', 'https://6.stg.html-load.com'];
const restored = (context) => Object.fromEntries([...context.storage].map(([origin, entries]) => [origin, entries]));
const opts = (extra = {}) => ({ userId: 'u', log: jest.fn(), ...extra });

describe('newContextRestoringStorage: the first tab does not wait for the whole profile', () => {
  test("restores the requested tab's origin before it returns, and the others in the background", async () => {
    const browser = fakeBrowser([]);
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { viewport: null, storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://www.wikipedia.org/wiki/Main_Page' }));

    // Playwright gets the cookies and no origins, as with 0034.
    expect(browser.newContext).toHaveBeenCalledTimes(1);
    expect(context.options.viewport).toBeNull();
    expect(context.options.storageState).toEqual({ cookies, origins: [] });
    // The tab's origin is ready; the rest are not, yet.
    expect(Object.keys(restored(context))).toEqual(['https://www.wikipedia.org']);
    expect(log).toHaveBeenCalledWith('info', 'storage state restore: first origin ready', expect.objectContaining({
      userId: 'u', firstOrigin: 'https://www.wikipedia.org', ms: expect.any(Number), background: 4,
    }));

    await backgroundDone(context);
    expect(restored(context)).toEqual(Object.fromEntries(origins.map((o) => [o.origin, o.localStorage])));
    expect(log).toHaveBeenCalledWith('info', 'storage state restore: background done', expect.objectContaining({
      userId: 'u', restored: 5, dropped: [], ms: expect.any(Number),
    }));
  });

  test('with no tab URL (or one whose origin holds nothing) it returns once the context exists', async () => {
    for (const firstUrl of [undefined, 'about:blank', 'https://elsewhere.example/', 'not a url']) {
      const browser = fakeBrowser([]);
      const log = jest.fn();
      const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl }));
      expect(restored(context)).toEqual({});
      expect(log).toHaveBeenCalledWith('info', 'storage state restore: first origin ready', expect.objectContaining({ firstOrigin: null, background: 5 }));
      await backgroundDone(context);
      expect(Object.keys(restored(context))).toHaveLength(5);
    }
  });

  test('the restore page is never one of the context pages camofox counts, and is closed when done', async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? held : tick()) });
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    await tick();
    // The background is still running on its page...
    expect(context.allPages.filter((p) => !p.closed)).toHaveLength(1);
    // ...which pages() leaves out: tab counts, the orphan reaper and the VNC window lookup all read pages().
    expect(context.pages()).toEqual([]);
    const tab = await context.newPage();
    expect(context.pages()).toEqual([tab]);
    release();
    await backgroundDone(context);
    expect(context.allPages.filter((p) => p !== tab).every((p) => p.closed)).toBe(true);
    expect(context.allPages[0].route).toHaveBeenCalledWith('**/*', expect.any(Function));
  });

  test('origins with nothing in localStorage are not visited, and nothing is intercepted', async () => {
    const browser = fakeBrowser([]);
    const empty = [{ origin: 'https://example.com', localStorage: [] }, { origin: 'https://example.org' }];
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins: empty } }, opts());
    expect(context.newPage).not.toHaveBeenCalled();
    expect(context.route).not.toHaveBeenCalled();
    expect(context.addInitScript).not.toHaveBeenCalled();
    expect(context.options.storageState).toEqual({ cookies, origins: [] });
  });
});

describe('newContextRestoringStorage: nothing reaches an origin before its localStorage is restored', () => {
  test('a document request to a pending origin moves it to the front, and goes on once it is restored', async () => {
    const order = [];
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); await tick(); } });
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    const nav = await request(context, 'https://example.org/account');
    // The page saw the saved entries on its first load, and the request went on through any other handlers.
    expect(nav.action).toBe('fallback');
    expect(nav.saw).toEqual(origins[4].localStorage);
    // It jumped the queue: at most the origin already in flight went before it.
    expect(order.indexOf('https://example.org')).toBeLessThanOrEqual(2);
    expect(Object.keys(restored(context)).length).toBeLessThan(5);
    await backgroundDone(context);
  });

  test('iframes and popups are documents too; other requests, and restored origins, pass straight through', async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? held : tick()) });
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    for (const type of ['script', 'xhr', 'fetch', 'image', 'stylesheet']) {
      expect((await request(context, 'https://example.org/x', type)).action).toBe('fallback');
    }
    expect((await request(context, 'https://example.com/again')).action).toBe('fallback');
    expect((await request(context, 'https://not-saved.example/')).action).toBe('fallback');
    let settled = false;
    const nav = request(context, 'https://example.org/frame').then((r) => { settled = true; return r; });
    for (let i = 0; i < 20; i++) await tick();
    expect(settled).toBe(false);
    release();
    expect((await nav).saw).toEqual(origins[4].localStorage);
    await backgroundDone(context);
  });

  test('a redirect to a pending origin is not restored first: the page that lands there keeps its own localStorage, and the origin is logged as dropped-for-live', async () => {
    const order = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); if (origin === 'https://7.html-load.com') await gate; await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    context.emit('request', hop('https://example.org/after'));
    context.emit('request', hop('https://example.org/after'));
    release();
    for (let i = 0; i < 20; i++) await tick();
    await liveCommit(context, 'https://example.org/after', [{ name: 'live', value: '1' }]);
    await backgroundDone(context);
    expect(order).not.toContain('https://example.org');
    expect(context.storage.get('https://example.org')).toEqual([{ name: 'live', value: '1' }]);
    const said = log.mock.calls.filter((c) => c[1].includes('dropped-for-live'));
    expect(said).toEqual([[ 'info', expect.any(String), { userId: 'u', origin: 'https://example.org' } ]]);
    const done = log.mock.calls.find((c) => c[1] === 'storage state restore: background done');
    expect(done[2]).toMatchObject({ restored: 4, dropped: [], droppedForLive: ['https://example.org'] });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/"v4"|"value"/);
    const exported = await context.storageState();
    expect(exported.origins.find((o) => o.origin === 'https://example.org').localStorage).toEqual([{ name: 'live', value: '1' }]);
  });

  test('any real page committing on a pending origin drops it for live, a subframe included, with no redirect before it', async () => {
    const order = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); if (origin === 'https://7.html-load.com') await gate; await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    for (let i = 0; i < 5; i++) await tick();
    await liveCommit(context, 'https://www.wikipedia.org/', [{ name: 'live', value: 'w' }]);
    await liveCommit(context, 'https://6.stg.html-load.com/ad', null, { subframe: true });
    release();
    await backgroundDone(context);
    expect(order).toEqual(['https://example.com', 'https://7.html-load.com', 'https://example.org']);
    expect(context.storage.get('https://www.wikipedia.org')).toEqual([{ name: 'live', value: 'w' }]);
    expect(context.storage.get('https://6.stg.html-load.com')).toBeUndefined();
    const done = log.mock.calls.find((c) => c[1] === 'storage state restore: background done');
    expect(done[2].droppedForLive).toEqual(['https://www.wikipedia.org', 'https://6.stg.html-load.com']);
  });

  test('a page that commits on the origin being written lets that write finish, and says so', async () => {
    const order = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); if (origin === 'https://example.org') await gate; await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    for (let i = 0; i < 200 && !order.includes('https://example.org'); i++) await tick();
    context.emit('request', hop('https://example.org/after'));
    await liveCommit(context, 'https://example.org/after', [{ name: 'live', value: '1' }]);
    await liveCommit(context, 'https://example.org/again', [{ name: 'live', value: '1' }]);
    release();
    await backgroundDone(context);
    expect(context.storage.get('https://example.org')).toEqual(origins[4].localStorage);
    const said = log.mock.calls.filter((c) => c[1].includes('while its restore was writing'));
    expect(said).toEqual([[ 'info', expect.any(String), { userId: 'u', origin: 'https://example.org' } ]]);
    const done = log.mock.calls.find((c) => c[1] === 'storage state restore: background done');
    expect(done[2]).toMatchObject({ restored: 5, droppedForLive: [] });
  });

  test('a redirect whose page never lands leaves its origin to be restored after parkMs', async () => {
    const order = [];
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/', parkMs: 30 }));
    context.emit('request', hop('https://example.org/after'));
    await sleep(80);
    await backgroundDone(context);
    expect(order[order.length - 1]).toBe('https://example.org');
    expect(context.storage.get('https://example.org')).toEqual(origins[4].localStorage);
    expect(log.mock.calls.some((c) => c[1].includes('dropped-for-live'))).toBe(false);
    const done = log.mock.calls.find((c) => c[1] === 'storage state restore: background done');
    expect(done[2]).toMatchObject({ restored: 5, droppedForLive: [] });
  });

  test('a navigation to an origin a redirect is landing on is let through at once, not held', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const browser = fakeBrowser([], { onGoto: async (origin) => { if (origin === 'https://7.html-load.com') await gate; await tick(); } });
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    context.emit('request', hop('https://example.org/after'));
    const out = await request(context, 'https://example.org/other');
    expect(out).toEqual({ action: 'fallback', saw: undefined });
    await liveCommit(context, 'https://example.org/after', [{ name: 'live', value: '1' }]);
    release();
    await backgroundDone(context);
    expect(context.storage.get('https://example.org')).toEqual([{ name: 'live', value: '1' }]);
  });

  test('commits of the restore page itself, and of pages that are not on the web, change nothing', async () => {
    const order = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); if (origin === 'https://7.html-load.com') await gate; await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    for (let i = 0; i < 5; i++) await tick();
    const hidden = context.allPages.find((p) => !context.pages().includes(p));
    hidden.emit('framenavigated', { url: () => 'https://example.org/' });
    await liveCommit(context, 'about:blank', null);
    release();
    await backgroundDone(context);
    expect(order).toEqual(origins.map((o) => o.origin));
    expect(log.mock.calls.some((c) => c[1].includes('dropped-for-live') || c[1].includes('while its restore was writing'))).toBe(false);
  });

  test('requests that are not a redirect to a pending origin leave the queue alone', async () => {
    const order = [];
    const browser = fakeBrowser([], { onGoto: async (origin) => { order.push(origin); await tick(); } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/', parkMs: 1 }));
    context.emit('request', { resourceType: () => 'script', redirectedFrom: () => ({}), url: () => 'https://example.org/a.js' });
    context.emit('request', { resourceType: () => 'document', redirectedFrom: () => null, url: () => 'https://example.org/' });
    context.emit('request', hop('https://elsewhere.example/'));
    await backgroundDone(context);
    expect(order).toEqual(origins.map((o) => o.origin));
    expect(log.mock.calls.some((c) => c[1].includes('dropped-for-live'))).toBe(false);
  });

  test('nothing is added to the pages: no init script, no dialog, no request of its own', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    await backgroundDone(context);
    expect(context.addInitScript).not.toHaveBeenCalled();
    expect(context.listenerCount('dialog')).toBe(0);
  });

  test('the route and the redirect listener go the moment the background restore is done', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    expect(context.routes).toHaveLength(1);
    expect(context.listenerCount('request')).toBe(1);
    const [{ url, handler }] = context.routes;
    await backgroundDone(context);
    expect(context.unroute).toHaveBeenCalledWith(url, handler);
    expect(context.listenerCount('request')).toBe(0);
    // Afterwards a request is not intercepted at all.
    expect((await request(context, 'https://example.org/')).action).toBe('network');
  });

  test('a held request is let go when its origin is dropped, and the origin is logged by name only', async () => {
    const browser = fakeBrowser(['https://example.org']);
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    const nav = await request(context, 'https://example.org/');
    expect(nav.action).toBe('fallback');
    expect(nav.saw).toBeUndefined();
    await backgroundDone(context);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: background done', expect.objectContaining({
      restored: 4, dropped: [{ origin: 'https://example.org', error: 'page.goto: NS_ERROR_ABORT' }],
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('v4');
  });

  test('a held request is let go after holdTimeoutMs, never hung, and logged', async () => {
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? new Promise(() => {}) : tick()) });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/', holdTimeoutMs: 30 }));
    const nav = await request(context, 'https://example.org/');
    expect(nav.action).toBe('fallback');
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: let a page through before its origin was restored', expect.objectContaining({
      userId: 'u', origin: 'https://example.org', waitMs: expect.any(Number),
    }));
    await context.close();
  });
});

describe('newContextRestoringStorage: checkpoints never save a partial profile', () => {
  test('storageState() waits for the background restore, then exports every origin', async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? held : tick()) });
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    let exported = null;
    const checkpoint = context.storageState().then((s) => { exported = s; });
    for (let i = 0; i < 20; i++) await tick();
    expect(exported).toBeNull();
    release();
    await checkpoint;
    expect(exported.cookies).toEqual(cookies);
    expect(Object.fromEntries(exported.origins.map((o) => [o.origin, o.localStorage]))).toEqual(Object.fromEntries(origins.map((o) => [o.origin, o.localStorage])));
  });

  test('a checkpoint the restore cannot finish in time is skipped, not written with fewer origins', async () => {
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? new Promise(() => {}) : tick()) });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/', checkpointWaitMs: 30 }));
    await expect(context.storageState({ path: '/nonexistent/x.json' })).rejects.toMatchObject({ code: 'storage_restore_incomplete' });
    expect(context.exports).toBe(0);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: still running, checkpoint skipped', expect.objectContaining({ userId: 'u', left: expect.any(Number) }));
    await context.close();
  });

  test('a session closed mid-restore stops it cleanly: no origin is dropped, and nothing partial is exported', async () => {
    const browser = fakeBrowser([], { onGoto: (origin) => (origin === 'https://example.org' ? new Promise(() => {}) : tick()) });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/' }));
    const nav = request(context, 'https://example.org/');
    await context.close();
    expect((await nav).action).toBe('fallback');
    for (let i = 0; i < 20; i++) await tick();
    expect(log).toHaveBeenCalledWith('info', 'storage state restore: stopped', expect.objectContaining({ userId: 'u', left: expect.any(Number) }));
    expect(log).not.toHaveBeenCalledWith('warn', 'storage state restore: background done', expect.anything());
    await expect(context.storageState()).rejects.toMatchObject({ code: 'storage_restore_incomplete' });
    expect(context.exports).toBe(0);
  });

  test('an origin whose navigation failed after committing is forgotten, so a later checkpoint does not fail there', async () => {
    // #15948's case: a restricted port fails with no extension involved, after its error page committed.
    const browser = fakeBrowser([], { restricted: ['https://example.org:25'] });
    const log = jest.fn();
    const state = { cookies, origins: [origins[0], { origin: 'https://example.org:25', localStorage: [{ name: 'k', value: 'x' }] }, origins[2]] };
    const context = await newContextRestoringStorage(browser, { storageState: state }, opts({ log, firstUrl: 'https://example.com/' }));
    await backgroundDone(context);
    expect(browser.newContext).toHaveBeenCalledTimes(1);
    const exported = await context.storageState();
    expect(exported.cookies).toEqual(cookies);
    expect(exported.origins.map((o) => o.origin)).toEqual(['https://example.com', 'https://www.wikipedia.org']);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: background done', expect.objectContaining({
      dropped: [{ origin: 'https://example.org:25', error: 'page.goto: NS_ERROR_PORT_ACCESS_NOT_ALLOWED' }],
    }));
  });

  test('an origin a real page commits while a failed attempt lands there is kept in the export', async () => {
    let ctx;
    let ready;
    const isReady = new Promise((resolve) => { ready = resolve; });
    let committed = false;
    const browser = fakeBrowser([], {
      redirects: { 'https://example.org': 'https://live.example/' },
      onGoto: async (origin) => {
        if (origin === 'https://example.org' && !committed) {
          committed = true;
          await isReady;
          await liveCommit(ctx, 'https://live.example/', [{ name: 'live', value: '1' }]);
        }
        await tick();
      },
    });
    ctx = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' }));
    ready();
    await backgroundDone(ctx);
    expect(ctx.visited.has('https://live.example')).toBe(true);
    const exported = await ctx.storageState();
    expect(exported.origins.find((o) => o.origin === 'https://live.example')?.localStorage).toEqual([{ name: 'live', value: '1' }]);
  });

  test('a visited origin a page of the profile reached on its own is not forgotten with a failed one', async () => {
    const browser = fakeBrowser([], { restricted: ['https://example.org:25'] });
    const state = { cookies, origins: [origins[0], { origin: 'https://example.org:25', localStorage: [{ name: 'k', value: 'x' }] }] };
    const context = await newContextRestoringStorage(browser, { storageState: state }, opts({ firstUrl: 'https://example.com/' }));
    context.visited.add('https://tab.example');
    await backgroundDone(context);
    expect(context.visited.has('https://tab.example')).toBe(true);
    expect(context.visited.has('https://example.org:25')).toBe(false);
  });
});

describe('newContextRestoringStorage: origins that cannot be restored (0030, 0034)', () => {
  test('drops the origins an extension blocks, keeping every cookie and the origin its block page spilt onto', async () => {
    const browser = fakeBrowser(blocked);
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { viewport: null, storageState: { cookies, origins } }, opts({ userId: 'agent-profile', log }));
    await backgroundDone(context);
    // No rebuild: the context that serves the tab is the one that restored.
    expect(browser.newContext).toHaveBeenCalledTimes(1);
    expect(context.closeCount).toBe(0);
    expect(context.options.storageState.cookies).toEqual(cookies);
    expect(Object.keys(restored(context)).sort()).toEqual(['https://example.com', 'https://example.org', 'https://www.wikipedia.org']);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: background done', expect.objectContaining({
      userId: 'agent-profile',
      restored: 3,
      dropped: [
        { origin: 'https://7.html-load.com', error: 'page.goto: NS_ERROR_ABORT' },
        { origin: 'https://6.stg.html-load.com', error: 'page.goto: NS_ERROR_ABORT' },
      ],
    }));
    // Each failure gets a fresh page, so a block page cannot fail the origin after it; every page is closed.
    expect(context.allPages.length).toBeGreaterThan(1);
    for (const page of context.allPages) expect(page.close).toHaveBeenCalled();
    const exported = await context.storageState();
    expect(exported.origins.map((o) => o.origin).sort()).toEqual(['https://example.com', 'https://example.org', 'https://www.wikipedia.org']);
  });

  test('an origin that only failed because the page was on a block page is restored on its retry', async () => {
    const browser = fakeBrowser([]);
    const first = await browser.newContext();
    const realNewPage = first.newPage.getMockImplementation();
    let opened = 0;
    first.newPage.mockImplementation(async () => {
      const page = await realNewPage();
      if (opened++ === 0) page.goto.mockRejectedValueOnce(new Error('page.goto: NS_BINDING_ABORTED'));
      return page;
    });
    browser.newContext.mockResolvedValueOnce(first);
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log }));
    await backgroundDone(context);
    expect(context).toBe(first);
    expect(Object.keys(restored(context))).toHaveLength(origins.length);
    expect(log).toHaveBeenCalledWith('info', 'storage state restore: background done', expect.objectContaining({ restored: 5, dropped: [] }));
  });

  test('an origin whose stubbed navigation lands on another origin is dropped, not written there', async () => {
    const browser = fakeBrowser([], { redirects: { 'https://example.org': 'https://example.net/' } });
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log }));
    await backgroundDone(context);
    expect(context.storage.has('https://example.net')).toBe(false);
    expect(context.storage.has('https://example.org')).toBe(false);
    expect(context.visited.has('https://example.net')).toBe(false);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore: background done', expect.objectContaining({
      dropped: [{ origin: 'https://example.org', error: 'landed on https://example.net' }],
    }));
  });

  test('the page-side write replaces what the origin held with the saved entries', async () => {
    const browser = fakeBrowser([]);
    const context = await browser.newContext();
    context.storage.set('https://example.com', [{ name: 'stale', value: 'x' }]);
    browser.newContext.mockResolvedValueOnce(context);
    await newContextRestoringStorage(browser, { storageState: { cookies, origins: origins.slice(0, 1) } }, opts({ firstUrl: 'https://example.com/' }));
    expect(context.storage.get('https://example.com')).toEqual(origins[0].localStorage);
  });

  test('reads a storage state given as a path, as the persistence plugin passes it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-restore-'));
    const file = path.join(dir, 'storage-state.json');
    await fs.writeFile(file, JSON.stringify({ cookies, origins }));
    try {
      const browser = fakeBrowser(blocked);
      const context = await newContextRestoringStorage(browser, { storageState: file }, opts());
      await backgroundDone(context);
      expect(context.options.storageState.cookies).toEqual(cookies);
      expect(Object.keys(restored(context))).toHaveLength(3);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('origins holding IndexedDB stay with Playwright, which restores it', async () => {
    const browser = fakeBrowser([]);
    const idb = { origin: 'https://app.example', localStorage: [{ name: 'a', value: '1' }], indexedDB: [{ name: 'db', version: 1, stores: [] }] };
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins: [idb, origins[0], origins[2]] } }, opts());
    await backgroundDone(context);
    expect(context.options.storageState.origins).toEqual([idb]);
    expect(Object.keys(restored(context))).toEqual(['https://example.com', 'https://www.wikipedia.org']);
  });

  test("an IndexedDB origin Playwright cannot restore is dropped and newContext retried, as before", async () => {
    const browser = fakeBrowser(['https://7.html-load.com']);
    const log = jest.fn();
    const withIdb = (o) => ({ ...o, indexedDB: [{ name: 'db', version: 1, stores: [] }] });
    const state = { cookies, origins: origins.slice(0, 3).map(withIdb) };
    const context = await newContextRestoringStorage(browser, { storageState: state }, opts({ log }));
    expect(context.options.storageState.origins.map((o) => o.origin)).toEqual(['https://example.com', 'https://www.wikipedia.org']);
    expect(log).toHaveBeenCalledWith('warn', 'storage state restore failed; restoring without the origins that cannot be restored', expect.objectContaining({
      dropped: [{ origin: 'https://7.html-load.com', error: 'page.goto: NS_ERROR_ABORT' }],
      kept: 2,
    }));
  });

  test("a failure to open the restore page before the context is handed out closes the context and is rethrown", async () => {
    const browser = fakeBrowser([]);
    const context = await browser.newContext();
    context.newPage.mockRejectedValue(new Error('browserContext.newPage: ' + CLOSED));
    browser.newContext.mockResolvedValueOnce(context);
    await expect(newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/' })))
      .rejects.toThrow('has been closed');
    expect(context.closeCount).toBe(1);
  });

  test('without a storage state, newContext gets the options as given', async () => {
    const browser = fakeBrowser([]);
    const options = { viewport: null };
    const context = await newContextRestoringStorage(browser, options, opts());
    expect(context.options).toBe(options);
  });

  test('an error from newContext itself is rethrown', async () => {
    const browser = { newContext: jest.fn().mockRejectedValue(new Error(CLOSED)) };
    await expect(newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts()))
      .rejects.toThrow('has been closed');
    expect(browser.newContext).toHaveBeenCalledTimes(1);
  });
});

// A real tab's navigation, as Playwright reports it to the page's listeners.
function startNavigation(page) {
  page.emit('request', { isNavigationRequest: () => true, frame: () => page.mainFrame() });
}
function finishNavigation(page) {
  page.emit('requestfinished', {});
  page.emit('load');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('newContextRestoringStorage: the background restore yields to real pages', () => {
  test('it waits while a real page is loading, and resumes once that page has loaded and gone quiet', async () => {
    const browser = fakeBrowser([]);
    const log = jest.fn();
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ log, firstUrl: 'https://example.com/', quietMs: 40 }));
    const tab = await context.newPage();
    startNavigation(tab);
    const before = Object.keys(restored(context)).length;
    await sleep(60);
    // At most the origin already in flight finished while the tab loaded.
    expect(Object.keys(restored(context)).length).toBeLessThanOrEqual(before + 1);
    const paused = Object.keys(restored(context)).length;
    finishNavigation(tab);
    await sleep(15);
    expect(Object.keys(restored(context)).length).toBe(paused);
    await sleep(100);
    await backgroundDone(context);
    expect(Object.keys(restored(context))).toHaveLength(5);
    expect(log).toHaveBeenCalledWith('info', 'storage state restore: background done', expect.objectContaining({ pausedMs: expect.any(Number) }));
    const done = log.mock.calls.find((c) => c[1] === 'storage state restore: background done')[2];
    expect(done.pausedMs).toBeGreaterThanOrEqual(40);
  });

  test('an origin a page is waiting on is restored at once, even while a page is loading', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ firstUrl: 'https://example.com/', quietMs: 40 }));
    const tab = await context.newPage();
    startNavigation(tab);
    const nav = await request(context, 'https://example.org/');
    expect(nav.saw).toEqual(origins[4].localStorage);
    expect(Object.keys(restored(context)).length).toBeLessThan(5);
    finishNavigation(tab);
    await backgroundDone(context);
  });

  test('the restore pages do not count as real pages, and a closed tab stops counting', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ quietMs: 40 }));
    const tab = await context.newPage();
    startNavigation(tab);
    await sleep(30);
    tab.closed = true;
    tab.emit('close');
    await backgroundDone(context);
    expect(Object.keys(restored(context))).toHaveLength(5);
  });

  test('a page that never finishes loading pauses the background for at most maxBusyMs', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ quietMs: 20, maxBusyMs: 80 }));
    const tab = await context.newPage();
    startNavigation(tab);
    await sleep(40);
    expect(Object.keys(restored(context)).length).toBeLessThanOrEqual(1);
    await sleep(100);
    await backgroundDone(context);
    expect(Object.keys(restored(context))).toHaveLength(5);
  });

  test('yieldToPages: false restores straight through a loading page', async () => {
    const browser = fakeBrowser([]);
    const context = await newContextRestoringStorage(browser, { storageState: { cookies, origins } }, opts({ yieldToPages: false }));
    const tab = await context.newPage();
    startNavigation(tab);
    await backgroundDone(context);
    expect(Object.keys(restored(context))).toHaveLength(5);
  });
});
