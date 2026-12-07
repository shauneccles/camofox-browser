/**
 * Restore a saved storage state even when some of its origins cannot be restored.
 *
 * Playwright restores localStorage by navigating a hidden page to each saved origin, every request answered with a
 * stub through request interception, and fails the whole newContext() if any one navigation fails. Extensions see
 * those navigations before the interception does: Camoufox's bundled uBlock Origin cancels one to any origin its
 * lists block as a document (EasyList's ||html-load.com^$document) with NS_ERROR_ABORT, and then sends the tab to its
 * block page, which can abort the next origin's navigation instead. One ad-tech origin in a saved profile therefore
 * failed every POST /tabs for that userId, and the origin named in Playwright's error is not always the one at fault.
 *
 * On such a failure, each saved origin gets the same stubbed navigation on a page of its own in a throwaway context,
 * so one cancelled navigation cannot spill onto another, and the restore is retried without the origins that fail.
 * Every cookie is kept. The dropped origins are logged by name (never their values) and leave the profile at its
 * next checkpoint, since Playwright saves only the origins the context holds.
 */
import fs from 'node:fs/promises';

const STORAGE_STATE_ERROR = 'Error setting storage state:';
const PROBE_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 10000;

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

/**
 * The origins whose restore navigation fails on its own: [{ origin, error }], in the order given.
 */
export async function findUnrestorableOrigins(browser, origins, { concurrency = PROBE_CONCURRENCY, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const results = new Array(origins.length).fill(null);
  const probe = await browser.newContext();
  try {
    // As Playwright's restore page does: nothing reaches the network.
    await probe.route('**/*', (route) => route.fulfill({ body: '<html></html>' }).catch(() => {}));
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
 * browser.newContext(contextOptions), retried without the saved origins that cannot be restored when the storage
 * state restore fails. Any other failure, or a restore failure no single origin explains, is rethrown as it was.
 */
export async function newContextRestoringStorage(browser, contextOptions, { userId, log, findUnrestorable = findUnrestorableOrigins } = {}) {
  try {
    return await browser.newContext(contextOptions);
  } catch (err) {
    if (!contextOptions?.storageState || !isStorageStateRestoreError(err)) throw err;
    let state;
    try {
      state = await readStorageState(contextOptions.storageState);
    } catch {
      throw err;
    }
    const origins = Array.isArray(state?.origins) ? state.origins : [];
    const failed = origins.length ? await findUnrestorable(browser, origins.map((o) => o.origin)) : [];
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
