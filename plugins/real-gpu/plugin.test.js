import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, test, expect } from '@jest/globals';
import { parsePyJson } from 'camoufox/dist/pycompat.js';
import { configJson } from 'camoufox/dist/utils.js';
import { createRealGpu, createWebglWatchdog, register, WEBGL_CHECK } from './index.js';
import { readCamouConfig } from './gpu.js';

// The guard and the fitting, around the two launch hooks, with the probes replaced by real readings (fixtures/).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(HERE, 'fixtures', name), 'utf8');
const d3d12 = JSON.parse(fixture('d3d12-rtx3080ti.json'));
const noDxg = JSON.parse(fixture('d3d12-no-dxg.json'));

const SERVER_ENV = { PATH: '/usr/bin', HOME: '/home/u', CAMOFOX_ACCESS_KEY: 'k' };
function harness({ glx = d3d12.glx, webgl = d3d12.webgl, env = SERVER_ENV } = {}) {
  const logs = [];
  const calls = { glx: 0, webgl: 0 };
  const gpu = createRealGpu({
    env,
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
    glxProbe: async (args) => { calls.glx++; calls.glxArgs = args; return glx; },
    webglProbe: async (args) => { calls.webgl++; calls.webglArgs = args; return webgl; },
  });
  return { gpu, logs, calls };
}
// The options camoufox builds: its env, with the identity's config in CAMOU_CONFIG_n.
const built = (env) => ({ env: { ...env, CAMOU_CONFIG_1: configJson(parsePyJson(fixture('gtx980-linux-webgl.json'))) } });
const MESA = ['GALLIUM_DRIVER', 'force_gl_vendor', 'force_gl_renderer'];

describe('real-gpu guard (browser:launch-options)', () => {
  test('d3d12 on the NVIDIA adapter: the browser gets the driver and the adapter named as its Linux driver names it', async () => {
    const { gpu, logs, calls } = harness();
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    expect(lc.env).toEqual({ ...SERVER_ENV, GALLIUM_DRIVER: 'd3d12', force_gl_vendor: 'NVIDIA Corporation', force_gl_renderer: 'NVIDIA GeForce RTX 3080 Ti/PCIe/SSE2' });
    expect(calls.glxArgs.display).toBe(':7');
    expect(calls.webglArgs.display).toBe(':7');
    expect(logs.at(-1)).toMatchObject({ level: 'info', fields: { adapter: 'NVIDIA GeForce RTX 3080 Ti' } });
  });

  test('d3d12 unavailable: software rendering, no Mesa setting reaches the browser even when the server had them', async () => {
    const env = { ...SERVER_ENV, GALLIUM_DRIVER: 'd3d12', force_gl_vendor: 'NVIDIA Corporation', force_gl_renderer: 'NVIDIA GeForce RTX 3080 Ti/PCIe/SSE2' };
    const { gpu, logs, calls } = harness({ glx: noDxg.glx, webgl: noDxg.webgl, env });
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    expect(lc.env).toEqual(SERVER_ENV);
    for (const k of MESA) expect(lc.env).not.toHaveProperty(k);
    expect(calls.webgl).toBe(0);
    expect(calls.glxArgs.env).toEqual(SERVER_ENV);
    expect(logs.at(-1)).toMatchObject({ level: 'warn', fields: { reason: expect.stringMatching(/glx probe exited 1/) } });
  });

  test('GLX passes but the browser has no WebGL on d3d12: software rendering', async () => {
    const { gpu, logs } = harness({ webgl: noDxg.webgl });
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    expect(lc.env).toEqual(SERVER_ENV);
    expect(logs.at(-1).fields.reason).toMatch(/no WebGL/);
  });

  test('no virtual display: software rendering, nothing probed', async () => {
    const { gpu, calls } = harness();
    const lc = {};
    await gpu.onLaunchOptions(lc);
    expect(lc.env).toEqual(SERVER_ENV);
    expect(calls.glx + calls.webgl).toBe(0);
  });

  test('an adapter with no known Linux driver name: software rendering rather than an invented name', async () => {
    const { gpu, logs } = harness({ glx: { ...d3d12.glx, renderer: 'D3D12 (AMD Radeon RX 6800 XT)' } });
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    expect(lc.env).toEqual(SERVER_ENV);
    expect(logs.at(-1).fields.reason).toMatch(/AMD Radeon RX 6800 XT/);
  });
});

describe('real-gpu fitting (browser:launching)', () => {
  test('after a passing guard the identity claims only what the driver honours', async () => {
    const { gpu, logs } = harness();
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    const options = built(lc.env);
    await gpu.onLaunching({ options });
    const cfg = readCamouConfig(options.env);
    expect(cfg['webGl:parameters']['3379']).toBe(16384);
    expect(cfg['webGl2:parameters']['36183']).toBe(8);
    expect(cfg['webGl:renderer']).toBe('NVIDIA GeForce GTX 980, or similar');
    expect(options.env.GALLIUM_DRIVER).toBe('d3d12');
    expect(gpu.d3d12).toBe(true);
    expect(logs.at(-1)).toMatchObject({ level: 'info', fields: { changes: expect.arrayContaining(['webgl MAX_TEXTURE_SIZE 32768 -> 16384']) } });
  });

  test('after a refusal the software launch is left exactly as camoufox built it', async () => {
    const { gpu } = harness({ glx: noDxg.glx });
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    const options = built(lc.env);
    const before = JSON.stringify(options);
    await gpu.onLaunching({ options });
    expect(JSON.stringify(options)).toBe(before);
    expect(gpu.d3d12).toBe(false);
  });

  test('a d3d12 launch with no identity config to fit fails rather than claim limits the driver refuses', async () => {
    const { gpu } = harness();
    const lc = { virtual_display: ':7' };
    await gpu.onLaunchOptions(lc);
    await expect(gpu.onLaunching({ options: { env: { ...lc.env } } })).rejects.toThrow(/no CAMOU_CONFIG/);
  });

  test('each launch is guarded afresh: a refusal after a pass leaves the next launch unfitted', async () => {
    const readings = [d3d12.glx, noDxg.glx];
    const { gpu } = harness();
    gpu.glxProbe = async () => readings.shift();
    const first = { virtual_display: ':7' };
    await gpu.onLaunchOptions(first);
    await gpu.onLaunching({ options: built(first.env) });
    const second = { virtual_display: ':8' };
    await gpu.onLaunchOptions(second);
    expect(second.env.GALLIUM_DRIVER).toBeUndefined();
    const options = built(second.env);
    const before = JSON.stringify(options);
    await gpu.onLaunching({ options });
    expect(JSON.stringify(options)).toBe(before);
  });
});

describe('register', () => {
  test('hooks both launch events and the launched browser on the plugin bus', () => {
    const events = new EventEmitter();
    register({}, { events, log: () => {} });
    expect(events.listenerCount('browser:launch-options')).toBe(1);
    expect(events.listenerCount('browser:launching')).toBe(1);
    expect(events.listenerCount('browser:launched')).toBe(1);
  });
});

// The watchdog, against a stand-in browser whose page answers the WebGL check as told. A host that no longer answers
// is a check that never settles: seen live 2026-12-06, readPixels on example.com never returned while canvas 2D did.
const NEVER = () => new Promise(() => {});
function fakeBrowser(evaluate) {
  const b = new EventEmitter();
  b.opened = 0;
  b.evaluated = [];
  b.newContext = async (options) => {
    b.opened++;
    b.contextOptions = options;
    return {
      newPage: async () => ({ isClosed: () => false, evaluate: (expr) => { b.evaluated.push(expr); return evaluate(); } }),
      close: async () => {},
    };
  };
  return b;
}
function watchdogHarness(opts = {}) {
  const logs = [];
  const restarts = [];
  const watchdog = createWebglWatchdog({
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
    restart: async (reason) => { restarts.push(reason); },
    intervalMs: 3600000,
    deadlineMs: 50,
    ...opts,
  });
  return { watchdog, logs, restarts };
}

describe('real-gpu WebGL watchdog', () => {
  test('a WebGL host that never answers restarts the browser once, and the watchdog stops', async () => {
    const { watchdog, logs, restarts } = watchdogHarness();
    const browser = fakeBrowser(NEVER);
    await watchdog.start(browser);
    await watchdog.check();
    expect(restarts).toEqual(['webgl_unresponsive']);
    expect(logs).toContainEqual(expect.objectContaining({ level: 'error', msg: 'real-gpu: WebGL stopped answering, restarting the browser' }));
    expect(watchdog.running).toBe(false);
    await watchdog.check();
    expect(restarts).toHaveLength(1);
  });

  test('a WebGL host that answers: no restart, nothing logged, the same page every time', async () => {
    const { watchdog, logs, restarts } = watchdogHarness();
    const browser = fakeBrowser(async () => 'ok');
    await watchdog.start(browser);
    await watchdog.check();
    await watchdog.check();
    expect(restarts).toEqual([]);
    expect(logs).toEqual([]);
    expect(browser.opened).toBe(1);
    expect(browser.contextOptions).toEqual({ viewport: null });
    expect(browser.evaluated).toEqual([WEBGL_CHECK, WEBGL_CHECK]);
  });

  test('its page is opened at start, before any check, so it lies under the windows opened later', async () => {
    const { watchdog } = watchdogHarness();
    const browser = fakeBrowser(async () => 'ok');
    await watchdog.start(browser);
    expect(browser.opened).toBe(1);
    expect(browser.evaluated).toEqual([]);
    expect(watchdog.running).toBe(true);
    watchdog.stop();
  });

  test('a check that fails outright is not a frozen host: logged, no restart, the page reopened next time', async () => {
    const { watchdog, logs, restarts } = watchdogHarness();
    const answers = [Promise.reject(new Error('Target page, context or browser has been closed\nCall log: ...')), Promise.resolve('ok')];
    const browser = fakeBrowser(() => answers.shift());
    await watchdog.start(browser);
    await watchdog.check();
    expect(restarts).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ level: 'warn', fields: { error: 'Target page, context or browser has been closed' } });
    await watchdog.check();
    expect(browser.opened).toBe(2);
    expect(restarts).toEqual([]);
    watchdog.stop();
  });

  test('no WebGL at all is logged, not restarted for', async () => {
    const { watchdog, logs, restarts } = watchdogHarness();
    await watchdog.start(fakeBrowser(async () => 'no webgl'));
    await watchdog.check();
    expect(restarts).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ level: 'warn', fields: { result: 'no webgl' } });
    watchdog.stop();
  });

  test('a check still waiting is not doubled by the next tick', async () => {
    const { watchdog, restarts } = watchdogHarness({ deadlineMs: 80 });
    const browser = fakeBrowser(NEVER);
    await watchdog.start(browser);
    await Promise.all([watchdog.check(), watchdog.check()]);
    expect(browser.evaluated).toHaveLength(1);
    expect(restarts).toHaveLength(1);
  });

  test('a browser that goes away stops the watchdog', async () => {
    const { watchdog } = watchdogHarness();
    const browser = fakeBrowser(async () => 'ok');
    await watchdog.start(browser);
    browser.emit('disconnected');
    expect(watchdog.running).toBe(false);
  });

  test('the check, run for real in a page, reads back the green it drew', () => {
    // No browser here: run it against a minimal WebGL stand-in to pin the expression's contract.
    const calls = [];
    const gl = {
      COLOR_BUFFER_BIT: 1, RGBA: 2, UNSIGNED_BYTE: 3,
      clearColor: (...a) => calls.push(['clearColor', ...a]),
      clear: () => calls.push(['clear']),
      readPixels: (x, y, w, h, f, t, px) => { px.set([0, 255, 0, 255]); calls.push(['readPixels']); },
      getExtension: () => ({ loseContext: () => calls.push(['lose']) }),
    };
    const document = { createElement: () => ({ getContext: () => gl }) };
    expect(new Function('document', 'return ' + WEBGL_CHECK)(document)).toBe('ok');
    expect(calls.map((c) => c[0])).toEqual(['clearColor', 'clear', 'readPixels', 'lose']);
  });
});

describe('real-gpu watchdog wiring (browser:launched)', () => {
  function wired(d3d12) {
    const events = new EventEmitter();
    const started = [];
    let stopped = 0;
    const watchdog = { start: (b) => { started.push(b); }, stop: () => { stopped++; } };
    register({}, { events, log: () => {} }, {}, { gpu: { d3d12, onLaunchOptions: async () => {}, onLaunching: async () => {} }, watchdog });
    return { events, started, stopped: () => stopped };
  }

  test('a d3d12 launch is watched', () => {
    const { events, started } = wired(true);
    const browser = {};
    events.emit('browser:launched', { browser });
    expect(started).toEqual([browser]);
  });

  test('a software launch is not, and a watchdog left from an earlier launch stops', () => {
    const { events, started, stopped } = wired(false);
    events.emit('browser:launched', { browser: {} });
    expect(started).toEqual([]);
    expect(stopped()).toBe(1);
  });
});
