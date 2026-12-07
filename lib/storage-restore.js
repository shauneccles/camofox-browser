/**
 * Restore a saved storage state quickly, and even when some of its origins cannot be restored.
 *
 * Playwright restores localStorage by navigating one hidden page to each saved origin in turn, every request answered
 * with a stub, and running a script there that first unregisters the origin's service workers and enumerates and
 * deletes its IndexedDB databases. In a new context those are always empty, but asking still makes the browser set up
 * the origin's quota storage, and Camoufox 158's Gecko does about twice the fsyncs of 152 doing it: with the profile on
 * disk, ~150 ms an origin, so a 111-origin profile took 25-30 s before its first tab could open (5-11 s on 152).
 * So the cookies go through newContext and this module writes each origin's localStorage itself, on one stubbed page,
 * skipping those calls. Origins that hold IndexedDB are still left to Playwright, which restores it.
 *
 * Playwright also fails the whole newContext() if any one navigation fails. Extensions see those navigations before
 * the stub does: Camoufox's bundled uBlock Origin cancels one to any origin its lists block as a document (EasyList's
 * ||html-load.com^$document) with NS_ERROR_ABORT, and then sends the tab to its block page, which can abort the next
 * origin's navigation instead. Here an origin that fails is tried once more on a fresh page, so the block page cannot
 * take the next origin with it, and dropped if it fails again. Every cookie is kept. The dropped origins are logged by
 * name (never their values) and leave the profile at its next checkpoint, since Playwright saves only the origins the
 * context holds.
 */
import fs from 'node:fs/promises';

const STORAGE_STATE_ERROR = 'Error setting storage state:';
const PROBE_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 10000;
const STUB_BODY = '<html></html>';
const RESTORE_PASSES = 3;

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

/**
 * Write each origin's saved localStorage into context, one origin at a time on one page with every request stubbed.
 * An origin that fails is retried once on a fresh page, then dropped. Returns the dropped origins ([{ origin, error }])
 * and whether any attempt failed at all. A failure to open a page is not an origin's and is thrown.
 */
export async function restoreLocalStorage(context, origins, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const dropped = [];
  let failedAttempts = 0;
  let page = null;
  const openPage = async () => {
    const opened = await context.newPage();
    await stubEveryRequest(opened);
    return opened;
  };
  const restoreOn = async (target, { origin, localStorage }) => {
    await target.goto(origin, { timeout: timeoutMs });
    const landed = new URL(target.url()).origin;
    if (landed !== new URL(origin).origin) throw new Error(`landed on ${landed}`);
    await target.evaluate(writeLocalStorage, localStorage);
  };
  try {
    for (const saved of origins) {
      page ??= await openPage();
      try {
        await restoreOn(page, saved);
        continue;
      } catch {
        // Perhaps the previous origin's block page, not this origin: try it once more on a fresh page.
        failedAttempts += 1;
      }
      await page.close().catch(() => {});
      page = await openPage();
      try {
        await restoreOn(page, saved);
      } catch (err) {
        dropped.push({ origin: saved.origin, error: firstLine(err) });
        await page.close().catch(() => {});
        page = null;
      }
    }
  } finally {
    await page?.close().catch(() => {});
  }
  return { dropped, clean: failedAttempts === 0 };
}

/**
 * browser.newContext(contextOptions) with its storage state restored: cookies and IndexedDB origins by Playwright,
 * localStorage by restoreLocalStorage. Origins that cannot be restored are dropped and logged; any other failure
 * closes the context and is rethrown.
 */
export async function newContextRestoringStorage(browser, contextOptions, { userId, log, findUnrestorable = findUnrestorableOrigins, timeoutMs } = {}) {
  if (!contextOptions?.storageState) return await browser.newContext(contextOptions);
  let state;
  try {
    state = await readStorageState(contextOptions.storageState);
  } catch {
    // Unreadable: let Playwright report it as it always has.
    return await browser.newContext(contextOptions);
  }
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  const withIndexedDB = origins.filter((o) => o?.indexedDB?.length);
  const localOnly = origins.filter((o) => !o?.indexedDB?.length && o?.localStorage?.length);
  const playwrightState = { ...state, origins: withIndexedDB };
  const build = async (saved) => {
    const context = await newContextDroppingUnrestorable(browser, { ...contextOptions, storageState: playwrightState }, playwrightState, { userId, log, findUnrestorable });
    try {
      return { context, ...(await restoreLocalStorage(context, saved, { timeoutMs })) };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  };
  // A navigation that failed still left its page's origin (the failed one, or an extension's block page) among the
  // origins Playwright saves at every checkpoint, and that checkpoint would fail navigating back there. So a context
  // whose restore had any failed navigation is closed and rebuilt with only the origins that restored. uBlock blocks
  // nothing until its lists load just after launch, so an origin can pass once and fail the next time: a few passes.
  let saved = localOnly;
  const dropped = [];
  for (let pass = 1; ; pass++) {
    const built = await build(saved);
    if (built.clean) {
      if (dropped.length) {
        log?.('warn', 'storage state restore: dropped the origins that cannot be restored', { userId, dropped, kept: saved.length });
      }
      return built.context;
    }
    await built.context.close().catch(() => {});
    if (pass === RESTORE_PASSES) {
      const failing = built.dropped.map((d) => d.origin).join(', ') || 'an origin that failed once';
      throw new Error(`storage state restore did not complete cleanly in ${RESTORE_PASSES} passes: ${failing}`);
    }
    const failed = new Set(built.dropped.map((d) => d.origin));
    dropped.push(...built.dropped);
    saved = saved.filter((o) => !failed.has(o.origin));
  }
}
