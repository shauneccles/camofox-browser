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
    async onLaunchOptions(lc) {
      gpu.active = null;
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
      log('info', 'real-gpu: WebGL claims fitted to the driver', { adapter: active.adapter, renderer: cfg['webGl:renderer'], changes });
    },
  };
  return gpu;
}

export function register(app, ctx) {
  const gpu = createRealGpu({ log: ctx.log });
  ctx.events.on('browser:launch-options', (lc) => gpu.onLaunchOptions(lc));
  ctx.events.on('browser:launching', (payload) => gpu.onLaunching(payload));
}
