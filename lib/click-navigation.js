/**
 * Detects a click that took effect even though Playwright reported an error.
 *
 * A click that starts a navigation slower than the click's own timeout is
 * reported as a timeout. Retrying it with a fallback clicks a second time:
 * a second form submit, or a click on whatever is at that spot on the next
 * page. If the page URL changed since the click started, or the main frame
 * started a navigation request (a form POST whose response is still on its
 * way commits nothing for seconds), the click worked.
 *
 * Call dispose() when the click is over: the check listens for the page's
 * requests from the moment it is created.
 */
export function createNavigationCheck(page) {
  const urlBefore = page.url();
  let requested = false;
  let wake = null;
  const onRequest = (request) => {
    let mainFrameNavigation = false;
    try {
      mainFrameNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      mainFrameNavigation = false;
    }
    if (!mainFrameNavigation) return;
    requested = true;
    wake?.(true);
  };
  const listening = typeof page.on === 'function';
  if (listening) page.on('request', onRequest);

  async function navigatedSinceClick(timeoutMs) {
    if (requested || page.url() !== urlBefore) return true;
    if (!(timeoutMs > 0)) return false;
    const started = new Promise((resolve) => { wake = resolve; });
    const committed = page
      .waitForURL((url) => url.toString() !== urlBefore, { timeout: timeoutMs, waitUntil: 'commit' })
      .then(() => true, () => requested);
    try {
      return await Promise.race([committed, started]);
    } finally {
      wake = null;
    }
  }
  navigatedSinceClick.dispose = () => {
    wake = null;
    if (listening && typeof page.off === 'function') page.off('request', onRequest);
  };
  return navigatedSinceClick;
}
