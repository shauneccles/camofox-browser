// Recreating a context for every probe opens a top-level window on real displays.
export function createHealthProbe({ newContext, gotoTimeoutMs = 5000 } = {}) {
  let context = null;
  let page = null;

  function pageUsable() {
    try {
      return !!page && !page.isClosed();
    } catch {
      return false;
    }
  }

  async function teardown() {
    const [p, c] = [page, context];
    page = null;
    context = null;
    if (p) await Promise.resolve(p.close()).catch(() => {});
    if (c) await Promise.resolve(c.close()).catch(() => {});
  }

  async function ensure() {
    if (pageUsable()) return;
    await teardown();
    context = await newContext();
    page = await context.newPage();
  }

  return {
    async probe() {
      try {
        await ensure();
        await page.goto('about:blank', { timeout: gotoTimeoutMs });
        return;
      } catch {}
      await teardown();
      await ensure();
      await page.goto('about:blank', { timeout: gotoTimeoutMs });
    },

    // Opens a page of the probe's own and closes it. Juggler opens one page at a time for the whole browser, so when a
    // profile's page will not open and this one will not either, no page can open; a slow profile alone fails no probe.
    async probeNewPage({ timeoutMs = 15000 } = {}) {
      let opening = null;
      const open = async () => {
        await ensure();
        opening = context.newPage();
        return opening;
      };
      let timer;
      try {
        const fresh = await Promise.race([
          open(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no page opened in ${timeoutMs} ms`)), timeoutMs); }),
        ]);
        await Promise.resolve(fresh.close()).catch(() => {});
      } catch (err) {
        // A page that opens after all is closed rather than left behind.
        if (opening) Promise.resolve(opening).then((late) => late.close(), () => {}).catch(() => {});
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },

    dispose: teardown,
  };
}
