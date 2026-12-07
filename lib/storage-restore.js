/**
 * Restore a saved storage state quickly, and even when some of its origins cannot be restored.
 *
 * Playwright restores localStorage by navigating one hidden page to each saved origin in turn, every request answered
 * with a stub, and running a script there that first unregisters the origin's service workers and enumerates and
 * deletes its IndexedDB databases. In a new context those are always empty, but asking still makes the browser set up
 * the origin's quota storage, and Camoufox 158's Gecko does about twice the fsyncs of 152 doing it. So the cookies go
 * through newContext and this module writes each origin's localStorage itself, on one stubbed page, skipping those
 * calls. Origins that hold IndexedDB are still left to Playwright, which restores it.
 *
 * Even so each origin is a navigation, ~200-300 ms of browser CPU on Camoufox 158, and a big profile has a hundred
 * origins. So only the origin of the tab being opened (firstUrl) is restored before the context is handed out; the
 * others are restored afterwards, in the background, on the same kind of hidden page. Until that is done:
 * - every document request from the context's pages (main frames, iframes, popups) to an origin not yet restored is
 *   held by a context route, which moves that origin to the front of the queue and lets the request go on
 *   (route.fallback()) once it is restored or dropped, or after holdTimeoutMs;
 * - Firefox does not let Playwright route the request an HTTP redirect makes (Juggler: "we are not able to intercept
 *   subresource redirects, and it's unreliable for main requests"), and nothing that could hold the new document
 *   instead is invisible to it: a synchronous XHR from an init script files a deprecation report a ReportingObserver
 *   sees, and on a page whose CSP blocks connect-src a violation report to the site; an alert() did not hold page
 *   script under camofox. So a redirect is not held, and its origin is not restored first either: the page lands
 *   there first, and every write from the restore page would fire a storage event in it and wipe what it wrote. The
 *   origin is taken out of the queue (parked) and, once any real page's document commits on a pending or parked
 *   origin, dropped for good and logged as dropped-for-live: the page's own localStorage stands, and checkpoints save
 *   it. A parked origin no page reaches within parkMs goes back on the queue. An origin being written when a page
 *   commits there is the one race left: that write finishes, and it is logged;
 * - the restore page is left out of context.pages(), which camofox's tab counts, reapers and VNC window lookup read;
 * - context.storageState(), which every checkpoint calls, waits for the restore (checkpointWaitMs) and throws
 *   (code storage_restore_incomplete) rather than export a profile with fewer origins than were saved.
 * The route and the request listener are removed as soon as the restore finishes or the context closes: while a route is
 * installed Playwright turns off the HTTP cache for the context (on Camoufox, responses are not stored) and every
 * request makes a round trip through Node.
 *
 * Playwright also fails the whole newContext() if any one navigation fails. Extensions see those navigations before
 * the stub does: Camoufox's bundled uBlock Origin cancels one to any origin its lists block as a document (EasyList's
 * ||html-load.com^$document) with NS_ERROR_ABORT, and then sends the tab to its block page, which can abort the next
 * origin's navigation instead. Here an origin that fails is tried once more on a fresh page, so the block page cannot
 * take the next origin with it, and dropped if it fails again. Every cookie is kept. The dropped origins are logged by
 * name (never their values) and leave the profile at its next checkpoint. A navigation that fails after its error page
 * committed (a restricted port) leaves that origin among the ones Playwright exports at every checkpoint, which would
 * then fail navigating back there; the context is serving a tab and cannot be rebuilt, so the failed attempt's origins
 * are taken out of Playwright's record of visited origins (BrowserContext._origins, reached as the viewport shim
 * reaches the transport, through connection.toImpl).
 */
import fs from 'node:fs/promises';

const STORAGE_STATE_ERROR = 'Error setting storage state:';
const PROBE_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 10000;
const STUB_BODY = '<html></html>';
// The longest a page's request is held for its origin: the origin in flight, then this one, each with a retry, is
// under 2 x 2 x PROBE_TIMEOUT_MS at worst and ~0.5 s as measured. A navigation's own timeout still applies.
const HOLD_TIMEOUT_MS = 30000;
// The longest a checkpoint waits for the background restore before it is skipped. A 112-origin profile finished in
// ~25 s on a loaded host (2026-11-28); the persistence-interval plugin bounds a whole checkpoint at 30 s too.
const CHECKPOINT_WAIT_MS = 30000;
// The background restore yields to the context's real pages: it waits while any of them is loading, and until each
// has fired load and made no request for QUIET_MS. A page counts as loading for at most MAX_BUSY_MS from the start of
// its navigation, and as settling for at most MAX_QUIET_WAIT_MS after load, so a page that never loads, or polls
// forever, cannot hold the restore (and with it every checkpoint) back for good.
const QUIET_MS = 500;
const MAX_BUSY_MS = 15000;
const MAX_QUIET_WAIT_MS = 5000;
// How long an origin a redirect is going to stays out of the queue waiting for that page to commit there.
const PARK_MS = 10000;
const YIELD_POLL_MS = 100;
const INCOMPLETE = 'storage_restore_incomplete';

export function isStorageStateRestoreError(err) {
  return String(err?.message || '').includes(STORAGE_STATE_ERROR);
}

// What the restore navigation threw, without Playwright's call log, which lists every saved origin.
function restoreCause(err) {
  const message = String(err?.message || '');
  const after = message.slice(message.indexOf(STORAGE_STATE_ERROR) + STORAGE_STATE_ERROR.length);
  return after.split('\nCall log:')[0].trim().split('\n')[0];
}

function firstLine(err) {
  return String(err?.message || err).split('\n')[0];
}

async function readStorageState(storageState) {
  if (typeof storageState === 'string') return JSON.parse(await fs.readFile(storageState, 'utf8'));
  return storageState;
}

// As Playwright's restore page does: nothing reaches the network.
function stubEveryRequest(target) {
  return target.route('**/*', (route) => route.fulfill({ body: STUB_BODY }).catch(() => {}));
}

/**
 * The origins whose restore navigation fails on its own: [{ origin, error }], in the order given.
 */
export async function findUnrestorableOrigins(browser, origins, { concurrency = PROBE_CONCURRENCY, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const results = new Array(origins.length).fill(null);
  const probe = await browser.newContext();
  try {
    await stubEveryRequest(probe);
    let next = 0;
    const worker = async () => {
      while (next < origins.length) {
        const i = next++;
        const origin = origins[i];
        let page;
        try {
          page = await probe.newPage();
          await page.goto(origin, { timeout: timeoutMs });
          const landed = new URL(page.url()).origin;
          if (landed !== new URL(origin).origin) results[i] = { origin, error: `landed on ${landed}` };
        } catch (err) {
          results[i] = { origin, error: firstLine(err) };
        } finally {
          await page?.close().catch(() => {});
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, origins.length) }, worker));
  } finally {
    await probe.close().catch(() => {});
  }
  return results.filter(Boolean);
}

/**
 * browser.newContext(contextOptions), retried without the saved origins that cannot be restored when Playwright's
 * storage state restore fails. Any other failure, or a restore failure no single origin explains, is rethrown as it was.
 */
async function newContextDroppingUnrestorable(browser, contextOptions, state, { userId, log, findUnrestorable }) {
  try {
    return await browser.newContext(contextOptions);
  } catch (err) {
    const origins = state.origins;
    if (!origins.length || !isStorageStateRestoreError(err)) throw err;
    const failed = await findUnrestorable(browser, origins.map((o) => o.origin));
    if (!failed.length) throw err;
    const dropped = new Set(failed.map((f) => f.origin));
    const kept = origins.filter((o) => !dropped.has(o.origin));
    log?.('warn', 'storage state restore failed; restoring without the origins that cannot be restored', {
      userId,
      error: restoreCause(err),
      dropped: failed,
      kept: kept.length,
    });
    return await browser.newContext({ ...contextOptions, storageState: { ...state, origins: kept } });
  }
}

// Runs in the page: the origin's localStorage becomes exactly the saved entries, as Playwright's restore leaves it.
function writeLocalStorage(entries) {
  globalThis.localStorage.clear();
  for (const { name, value } of entries) globalThis.localStorage.setItem(name, value);
}

function originOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function timeout(ms) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

class BackgroundRestore {
  constructor(context, origins, { userId, log, timeoutMs, holdTimeoutMs, checkpointWaitMs, yieldToPages, quietMs, maxBusyMs, maxQuietWaitMs, parkMs }) {
    this.context = context;
    this.queue = [...origins];
    this.userId = userId;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.holdTimeoutMs = holdTimeoutMs;
    this.checkpointWaitMs = checkpointWaitMs;
    this.yieldToPages = yieldToPages;
    this.quietMs = quietMs;
    this.maxBusyMs = maxBusyMs;
    this.maxQuietWaitMs = maxQuietWaitMs;
    this.parkMs = parkMs;
    // Origins a redirect is on its way to, out of the queue until a page commits there (or parkMs passes).
    this.parked = new Map();
    this.droppedForLive = [];
    this.racedLive = new Set();
    // Every origin a real page's document has committed on: never taken out of Playwright's visited origins (forget).
    this.liveOrigins = new Set();
    this.tracked = new Map();
    this.pausedMs = 0;
    this.wakeUp = null;
    this.startedAt = Date.now();
    this.current = null;
    this.waiters = new Map();
    this.restored = 0;
    this.dropped = [];
    this.droppedOrigins = new Set();
    this.held = new Set();
    this.hidden = new Set();
    this.stopped = false;
    this.finished = false;
    this.error = null;
    this.warnedNoForget = false;
    this.matchAll = () => true;
    this.onRoute = (route) => this.handleRoute(route);
    this.onRequest = (request) => this.handleRequest(request);
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
  }

  get complete() {
    return this.finished && !this.stopped && !this.error;
  }

  left() {
    return this.queue.length + this.parked.size + (this.current ? 1 : 0);
  }

  isPending(origin) {
    return !this.finished && !this.stopped && (this.current === origin || this.queue.some((s) => s.origin === origin));
  }

  // Resolves once origin is restored, dropped, or the restore ends; never rejects.
  prioritize(origin) {
    if (!this.isPending(origin)) return Promise.resolve();
    const i = this.queue.findIndex((s) => s.origin === origin);
    if (i > 0) this.queue.unshift(...this.queue.splice(i, 1));
    let waiter = this.waiters.get(origin);
    if (!waiter) {
      waiter = {};
      waiter.promise = new Promise((resolve) => { waiter.resolve = resolve; });
      this.waiters.set(origin, waiter);
    }
    this.wake();
    return waiter.promise;
  }

  settle(origin) {
    const waiter = this.waiters.get(origin);
    if (!waiter) return;
    this.waiters.delete(origin);
    waiter.resolve();
  }

  releaseAll() {
    for (const origin of [...this.waiters.keys()]) this.settle(origin);
  }

  async install() {
    const { context } = this;
    const listPages = context.pages.bind(context);
    context.pages = () => listPages().filter((page) => !this.hidden.has(page));
    const exportState = context.storageState.bind(context);
    context.storageState = async (...args) => {
      await this.untilComplete();
      return exportState(...args);
    };
    const closeContext = context.close.bind(context);
    context.close = async (...args) => {
      this.stop();
      return closeContext(...args);
    };
    context.on?.('close', () => this.stop());
    context.on?.('page', (page) => this.trackPage(page));
    for (const page of listPages()) this.trackPage(page);
    context.on?.('request', this.onRequest);
    await context.route(this.matchAll, this.onRoute);
  }

  // An HTTP redirect's request cannot be routed, so it cannot be held, and a page may land on its origin at any moment:
  // take that origin out of the queue so the background never writes under the page. Its page committing there drops
  // it for live (handleCommit); a redirect that lands nowhere puts it back after parkMs.
  handleRequest(request) {
    let origin = null;
    try {
      if (request.resourceType() !== 'document' || !request.redirectedFrom()) return;
      origin = originOf(request.url());
    } catch {
      return;
    }
    if (!origin || this.finished || this.stopped || this.current === origin) return;
    const i = this.queue.findIndex((s) => s.origin === origin);
    if (i < 0) return;
    const [saved] = this.queue.splice(i, 1);
    const timer = setTimeout(() => this.unpark(origin), this.parkMs);
    timer.unref?.();
    this.parked.set(origin, { saved, timer });
    this.settle(origin);
  }

  unpark(origin) {
    const parked = this.parked.get(origin);
    if (!parked) return;
    clearTimeout(parked.timer);
    this.parked.delete(origin);
    this.queue.push(parked.saved);
    this.wake();
  }

  // A document of a real page committed: its origin's localStorage is now the page's, which no background write may
  // touch. One being written at that moment finishes (the race the header names).
  handleCommit(page, frame) {
    if (this.hidden.has(page) || this.finished || this.stopped) return;
    let origin = null;
    try {
      origin = originOf(frame.url());
    } catch {
      return;
    }
    if (!origin) return;
    this.liveOrigins.add(origin);
    if (this.current === origin) {
      if (this.racedLive.has(origin)) return;
      this.racedLive.add(origin);
      this.log?.('info', 'storage state restore: a page reached an origin while its restore was writing; that write finishes', { userId: this.userId, origin });
      return;
    }
    const parked = this.parked.get(origin);
    const i = this.queue.findIndex((s) => s.origin === origin);
    if (!parked && i < 0) return;
    if (parked) {
      clearTimeout(parked.timer);
      this.parked.delete(origin);
    } else {
      this.queue.splice(i, 1);
    }
    this.droppedForLive.push(origin);
    this.log?.('info', 'storage state restore: dropped-for-live, a page reached the origin before its restore', { userId: this.userId, origin });
    this.settle(origin);
    this.wake();
  }

  async untilComplete() {
    if (!this.finished && !this.stopped) {
      const wait = timeout(this.checkpointWaitMs);
      await Promise.race([this.done, wait.promise]);
      wait.cancel();
    }
    if (this.complete) return;
    if (this.stopped || this.error) {
      this.log?.('warn', 'storage state restore: did not finish, checkpoint skipped', { userId: this.userId, left: this.left() });
    } else {
      this.log?.('warn', 'storage state restore: still running, checkpoint skipped', { userId: this.userId, left: this.left(), waitedMs: this.checkpointWaitMs });
    }
    throw Object.assign(new Error('storage state restore has not finished: checkpoint skipped, the saved profile is kept'), { code: INCOMPLETE });
  }

  stop() {
    if (this.finished || this.stopped) return;
    this.stopped = true;
    for (const origin of [...this.parked.keys()]) this.unpark(origin);
    this.releaseAll();
    this.wake();
  }

  wake() {
    const wakeUp = this.wakeUp;
    this.wakeUp = null;
    wakeUp?.();
  }

  // Follow a page of the context: whether it is loading, and when it last made a request.
  trackPage(page) {
    if (this.tracked.has(page) || typeof page?.on !== 'function') return;
    const state = { loading: false, navigatedAt: 0, loadedAt: 0, lastRequestAt: 0, inflight: 0 };
    this.tracked.set(page, state);
    const settled = () => {
      state.inflight = Math.max(0, state.inflight - 1);
      state.lastRequestAt = Date.now();
      this.wake();
    };
    page.on('request', (request) => {
      state.inflight += 1;
      state.lastRequestAt = Date.now();
      let mainFrameNavigation = false;
      try {
        mainFrameNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch { /* a request without a frame */ }
      if (mainFrameNavigation) {
        state.loading = true;
        state.navigatedAt = Date.now();
      }
      this.wake();
    });
    page.on('requestfinished', settled);
    page.on('requestfailed', settled);
    page.on('load', () => {
      state.loading = false;
      state.loadedAt = Date.now();
      this.wake();
    });
    page.on('framenavigated', (frame) => this.handleCommit(page, frame));
    page.on('close', () => {
      this.tracked.delete(page);
      this.wake();
    });
  }

  // How long a real page still holds the background back, 0 when none does.
  busyFor(now = Date.now()) {
    let longest = 0;
    for (const [page, s] of this.tracked) {
      if (this.hidden.has(page) || page.isClosed?.() || page.closed) continue;
      let left = 0;
      if (s.loading) {
        left = s.navigatedAt + this.maxBusyMs - now;
      } else if (s.loadedAt) {
        const cap = s.loadedAt + this.maxQuietWaitMs - now;
        const quiet = s.inflight > 0 ? cap : Math.min(cap, s.lastRequestAt + this.quietMs - now);
        left = Math.min(cap, quiet);
      }
      longest = Math.max(longest, left);
    }
    return longest;
  }

  // Before each background origin: wait while a real page is loading or settling, unless a page waits on that origin.
  async untilPagesQuiet() {
    if (!this.yieldToPages) return;
    let pausedAt = 0;
    for (;;) {
      if (this.stopped || !this.queue.length || this.waiters.has(this.queue[0].origin)) break;
      const busy = this.busyFor();
      if (busy <= 0) break;
      pausedAt ||= Date.now();
      const nap = timeout(Math.min(busy, YIELD_POLL_MS));
      await Promise.race([new Promise((resolve) => { this.wakeUp = resolve; }), nap.promise]);
      nap.cancel();
    }
    if (pausedAt) this.pausedMs += Date.now() - pausedAt;
  }

  async handleRoute(route) {
    const request = route.request();
    let url = null;
    try {
      url = new URL(request.url());
    } catch { /* not a URL we hold */ }
    if (url && request.resourceType() === 'document') await this.hold(url.origin, 'navigation');
    await route.fallback().catch(() => {});
  }

  async hold(origin, by) {
    if (!this.isPending(origin)) return;
    const started = Date.now();
    const wait = timeout(this.holdTimeoutMs);
    const inTime = await Promise.race([this.prioritize(origin).then(() => true), wait.promise]);
    wait.cancel();
    const fields = { userId: this.userId, origin, by, waitMs: Date.now() - started };
    if (!inTime) {
      this.log?.('warn', 'storage state restore: let a page through before its origin was restored', fields);
    } else if (!this.held.has(origin)) {
      this.held.add(origin);
      const outcome = this.droppedOrigins.has(origin) ? 'dropped' : this.droppedForLive.includes(origin) || this.parked.has(origin) ? 'live' : this.stopped ? 'stopped' : 'restored';
      this.log?.('info', 'storage state restore: held a page until its origin was ready', { ...fields, outcome });
    }
  }

  // Playwright's record of the origins this context's frames have committed, which storageState() exports.
  visitedOrigins() {
    try {
      const impl = this.context._connection?.toImpl?.(this.context);
      return impl?._origins instanceof Set ? impl._origins : null;
    } catch {
      return null;
    }
  }

  // Take what a failed attempt committed out of that record, leaving what any other page of the context reached,
  // before the attempt or during it.
  forget(before, origin, page) {
    const visited = this.visitedOrigins();
    if (!visited || !before) {
      if (!this.warnedNoForget) {
        this.warnedNoForget = true;
        this.log?.('warn', 'storage state restore: cannot reach Playwright\'s visited origins; a checkpoint may fail on a dropped origin', { userId: this.userId });
      }
      return;
    }
    const committed = new Set([originOf(origin)]);
    let landed = null;
    try { landed = originOf(page.url()); } catch { /* closed */ }
    if (landed) committed.add(landed);
    for (const o of [...visited]) {
      if (!before.has(o) && committed.has(o) && !this.liveOrigins.has(o)) visited.delete(o);
    }
  }

  async openPage() {
    const page = await this.context.newPage();
    this.hidden.add(page);
    await stubEveryRequest(page);
    return page;
  }

  async closePage(page) {
    await page?.close().catch(() => {});
  }

  // null when the origin's localStorage was written, else why not.
  async attempt(page, { origin, localStorage }) {
    const visited = this.visitedOrigins();
    const before = visited ? new Set(visited) : null;
    try {
      await page.goto(origin, { timeout: this.timeoutMs });
      const landed = new URL(page.url()).origin;
      if (landed !== new URL(origin).origin) throw new Error(`landed on ${landed}`);
      await page.evaluate(writeLocalStorage, localStorage);
      return null;
    } catch (err) {
      if (!this.stopped) this.forget(before, origin, page);
      return firstLine(err);
    }
  }

  async run() {
    let page = null;
    try {
      while ((this.queue.length || this.parked.size) && !this.stopped) {
        if (!this.queue.length) {
          // Only parked origins left: wait for their pages to land, or for parkMs to put them back.
          await new Promise((resolve) => { this.wakeUp = resolve; });
          continue;
        }
        await this.untilPagesQuiet();
        if (this.stopped || !this.queue.length) continue;
        const saved = this.queue.shift();
        this.current = saved.origin;
        try {
          page ??= await this.openPage();
          let error = await this.attempt(page, saved);
          if (error && !this.stopped) {
            // Perhaps the previous origin's block page, not this origin: try it once more on a fresh page.
            await this.closePage(page);
            page = await this.openPage();
            error = await this.attempt(page, saved);
          }
          if (this.stopped) {
            this.queue.unshift(saved);
            break;
          }
          if (error) {
            this.dropped.push({ origin: saved.origin, error });
            this.droppedOrigins.add(saved.origin);
            await this.closePage(page);
            page = null;
          } else {
            this.restored += 1;
          }
        } finally {
          this.current = null;
          this.settle(saved.origin);
        }
      }
    } catch (err) {
      // A page could not be opened: the context is gone, or going.
      if (!this.stopped) this.error = err;
    } finally {
      await this.closePage(page);
      this.releaseAll();
      await this.teardown();
      this.finished = true;
      const fields = { userId: this.userId, restored: this.restored, ms: Date.now() - this.startedAt, pausedMs: this.pausedMs };
      if (this.stopped) {
        this.log?.('info', 'storage state restore: stopped', { ...fields, left: this.queue.length });
      } else if (this.error) {
        this.log?.('warn', 'storage state restore failed', { ...fields, left: this.queue.length, error: firstLine(this.error) });
      } else {
        this.log?.(this.dropped.length ? 'warn' : 'info', 'storage state restore: background done', { ...fields, dropped: this.dropped, droppedForLive: this.droppedForLive });
      }
      this.resolveDone();
    }
  }

  async teardown() {
    this.context.off?.('request', this.onRequest);
    await Promise.resolve(this.context.unroute(this.matchAll, this.onRoute)).catch(() => {});
  }

  // Restores firstOrigin (when given) before it resolves; the rest go on in the background.
  async start(firstOrigin) {
    await this.install();
    const first = firstOrigin ? this.prioritize(firstOrigin) : null;
    this.running = this.run();
    if (first) await first;
    if (this.error) throw this.error;
  }
}

/**
 * browser.newContext(contextOptions) with its storage state restored: cookies and IndexedDB origins by Playwright, the
 * localStorage of firstUrl's origin before it resolves, and every other origin's in the background (see above).
 * Origins that cannot be restored are dropped and logged; a failure before the context is handed out closes it and
 * is rethrown.
 */
export async function newContextRestoringStorage(browser, contextOptions, {
  userId,
  log,
  findUnrestorable = findUnrestorableOrigins,
  timeoutMs = PROBE_TIMEOUT_MS,
  firstUrl,
  holdTimeoutMs = HOLD_TIMEOUT_MS,
  checkpointWaitMs = CHECKPOINT_WAIT_MS,
  yieldToPages = true,
  quietMs = QUIET_MS,
  maxBusyMs = MAX_BUSY_MS,
  maxQuietWaitMs = MAX_QUIET_WAIT_MS,
  parkMs = PARK_MS,
} = {}) {
  if (!contextOptions?.storageState) return await browser.newContext(contextOptions);
  let state;
  try {
    state = await readStorageState(contextOptions.storageState);
  } catch {
    // Unreadable: let Playwright report it as it always has.
    return await browser.newContext(contextOptions);
  }
  const started = Date.now();
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  const withIndexedDB = origins.filter((o) => o?.indexedDB?.length);
  const localOnly = origins.filter((o) => !o?.indexedDB?.length && o?.localStorage?.length);
  const playwrightState = { ...state, origins: withIndexedDB };
  const context = await newContextDroppingUnrestorable(browser, { ...contextOptions, storageState: playwrightState }, playwrightState, { userId, log, findUnrestorable });
  if (!localOnly.length) return context;

  const restore = new BackgroundRestore(context, localOnly, {
    userId, log, timeoutMs, holdTimeoutMs, checkpointWaitMs, yieldToPages, quietMs, maxBusyMs, maxQuietWaitMs, parkMs,
  });
  const wanted = originOf(firstUrl);
  const firstOrigin = wanted && localOnly.some((o) => o.origin === wanted) ? wanted : null;
  try {
    await restore.start(firstOrigin);
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
  log?.('info', 'storage state restore: first origin ready', { userId, firstOrigin, ms: Date.now() - started, background: restore.left() });
  return context;
}
