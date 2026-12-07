/**
 * real-gpu: render on the host's GPU through Mesa's d3d12 driver (WSL2), with an identity that claims that GPU and only
 * what its driver honours. Off unless ENABLE_REAL_GPU=1; the server's own environment never carries the Mesa settings.
 *
 * Before every browser launch (browser:launch-options) a guard reads the renderer twice on the launch's own display,
 * each with GALLIUM_DRIVER=d3d12 and no forced names, so neither reading can be fooled by the name the identity will
 * claim: Mesa's GL strings through GLX (glx-probe.py: D3D12, accelerated, not WARP) and WebGL as this Camoufox binary
 * reports it with no identity and the renderer unsanitized (probe.js). Only when both agree on a hardware D3D12 adapter
 * does the browser get GALLIUM_DRIVER=d3d12 and Mesa's force_gl_vendor/force_gl_renderer set to the strings the
 * adapter's own Linux driver reports; camoufox's host-GPU probe then reads that name and the identity claims it, with
 * the canvas left uncovered because it really renders there. Anything else, and the launch renders in software as
 * before, under a drawn GPU, never llvmpipe under the forced name. A d3d12 driver that is unavailable gives the browser
 * no WebGL at all, so the guard is what keeps it working.
 *
 * After the identity is built (browser:launching) its WebGL claims are fitted to the driver (gpu.js clampWebgl): fpgen
 * recorded the GPU on NVIDIA's Linux driver (MAX_TEXTURE_SIZE 32768, MAX_SAMPLES 32, ...), and the d3d12 driver
 * refuses what D3D12 cannot do (16384, 8). Measured 2026-11-28: 15 values in the two contexts.
 *
 * While a d3d12 browser runs, a watchdog checks that WebGL still answers (createWebglWatchdog). WebGL runs out of
 * process: a page's WebGL call waits on the browser's WebGL host, and a host that stops answering leaves every page
 * that touches WebGL frozen for good (evaluate, snapshot and screenshot time out) while other pages work. Seen
 * 2026-12-05/06: 22 hours, a d3d12 launch whose WebGL host sat on a lock. Only a new browser clears it, so the
 * watchdog restarts the browser.
 */
import { glxProbe, webglProbe } from './probe.js';
import { glxVerdict, webglVerdict, linuxDriverNames, clampWebgl, readCamouConfig, writeCamouConfig } from './gpu.js';

const MESA_KEYS = ['GALLIUM_DRIVER', 'force_gl_vendor', 'force_gl_renderer', 'MESA_D3D12_DEFAULT_ADAPTER_NAME'];

export function createRealGpu({ env = process.env, log = () => {}, glxProbe: glx = glxProbe, webglProbe: webgl = webglProbe } = {}) {
  const gpu = {
    glxProbe: glx,
    webglProbe: webgl,
    // The reading the launch being built passed with, or null when it renders in software.
    active: null,
    // Whether the browser last launched renders on d3d12: the watchdog runs for those launches only.
    d3d12: false,
    async onLaunchOptions(lc) {
      gpu.active = null;
      gpu.d3d12 = false;
      const base = { ...(lc.env ?? env) };
      for (const k of MESA_KEYS) delete base[k];
      lc.env = base;
      const refuse = (reason) => { log('warn', 'real-gpu: rendering in software', { reason }); };
      const display = lc.virtual_display;
      if (!display) return refuse('no virtual display');
      const glxReading = await gpu.glxProbe({ env: base, display });
      const g = glxVerdict(glxReading);
      if (!g.ok) return refuse(g.reason);
      const names = linuxDriverNames(g.adapter);
      if (!names) return refuse('no Linux driver name is known for ' + g.adapter);
      const webglReading = await gpu.webglProbe({ env: base, display, executablePath: lc.executable_path });
      const w = webglVerdict(webglReading, glxReading);
      if (!w.ok) return refuse(w.reason);
      lc.env = { ...base, GALLIUM_DRIVER: 'd3d12', force_gl_vendor: names.vendor, force_gl_renderer: names.renderer };
      gpu.active = { webgl: webglReading, adapter: g.adapter };
      log('info', 'real-gpu: rendering on d3d12', { adapter: g.adapter, renderer: names.renderer, display });
    },
    async onLaunching({ options }) {
      const active = gpu.active;
      gpu.active = null;
      if (!active) return;
      const cfg = readCamouConfig(options.env || {});
      // Launching without fitting would claim limits the driver refuses; dropping d3d12 now would put llvmpipe under
      // the NVIDIA name camoufox has already read. Neither: this launch fails, and the next is guarded afresh.
      if (!cfg) throw new Error('real-gpu: no CAMOU_CONFIG in the launch to fit to the d3d12 driver');
      const { changes } = clampWebgl(cfg, active.webgl);
      writeCamouConfig(options.env, cfg);
      gpu.d3d12 = true;
      log('info', 'real-gpu: WebGL claims fitted to the driver', { adapter: active.adapter, renderer: cfg['webGl:renderer'], changes });
    },
  };
  return gpu;
}

// One WebGL draw and a read back, in a 1x1 canvas whose context is released at once. readPixels waits on the WebGL
// host, so a host that no longer answers never returns.
export const WEBGL_CHECK = `(() => {
  const gl = document.createElement('canvas').getContext('webgl');
  if (!gl) return 'no webgl';
  gl.clearColor(0, 1, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return px[1] === 255 ? 'ok' : 'read ' + px.join(',');
})()`;

// Every 5 minutes, on a page of its own opened at launch, so it sits under every window agents and people open later
// (the display has no window manager and the newest window covers the rest; one opened later would cover a sign-in).
// A check that has not answered in 20 s restarts the browser. A check that fails outright (the page closed, the browser
// went away) is not a frozen host: it is logged and the page is opened again at the next check.
export function createWebglWatchdog({ log = () => {}, restart = null, intervalMs = 300000, deadlineMs = 20000 } = {}) {
  let browser = null;
  let context = null;
  let page = null;
  let timer = null;
  let busy = false;

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    browser = null;
    const c = context;
    context = null;
    page = null;
    // Not awaited: on a frozen host the close itself may never finish, and the restart closes the browser anyway.
    if (c) Promise.resolve().then(() => c.close()).catch(() => {});
  }

  async function open() {
    const c = context;
    context = null;
    page = null;
    if (c) Promise.resolve().then(() => c.close()).catch(() => {});
    context = await browser.newContext({ viewport: null });
    page = await context.newPage();
  }

  async function check() {
    if (busy || !browser) return;
    busy = true;
    try {
      if (!page || page.isClosed()) await open();
      let deadline;
      const verdict = await Promise.race([
        page.evaluate(WEBGL_CHECK).then((result) => ({ result }), (err) => ({ err })),
        new Promise((resolve) => { deadline = setTimeout(() => resolve({ frozen: true }), deadlineMs); }),
      ]);
      clearTimeout(deadline);
      if (verdict.frozen) {
        log('error', 'real-gpu: WebGL stopped answering, restarting the browser', { deadlineMs });
        stop();
        if (restart) await restart('webgl_unresponsive');
        else log('error', 'real-gpu: no restartBrowser in the plugin context; the browser keeps its frozen WebGL');
        return;
      }
      if (verdict.err) {
        log('warn', 'real-gpu: WebGL check failed', { error: String(verdict.err.message || verdict.err).split('\n')[0] });
        page = null;
        return;
      }
      if (verdict.result !== 'ok') log('warn', 'real-gpu: WebGL check read', { result: verdict.result });
    } catch (err) {
      log('warn', 'real-gpu: WebGL check could not open its page', { error: String(err.message || err).split('\n')[0] });
      page = null;
    } finally {
      busy = false;
    }
  }

  async function start(b) {
    stop();
    browser = b;
    b.on?.('disconnected', () => { if (browser === b) stop(); });
    try {
      await open();
    } catch (err) {
      log('warn', 'real-gpu: WebGL check could not open its page', { error: String(err.message || err).split('\n')[0] });
    }
    timer = setInterval(() => { check().catch(() => {}); }, intervalMs);
    timer.unref?.();
  }

  return { start, stop, check, get running() { return timer !== null; } };
}

export function register(app, ctx, _settings, {
  gpu = createRealGpu({ log: ctx.log }),
  watchdog = createWebglWatchdog({ log: ctx.log, restart: ctx.restartBrowser ?? null }),
} = {}) {
  ctx.events.on('browser:launch-options', (lc) => gpu.onLaunchOptions(lc));
  ctx.events.on('browser:launching', (payload) => gpu.onLaunching(payload));
  ctx.events.on('browser:launched', ({ browser }) => {
    if (!gpu.d3d12) return watchdog.stop();
    return watchdog.start(browser);
  });
}
