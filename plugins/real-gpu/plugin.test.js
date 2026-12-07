import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, test, expect } from '@jest/globals';
import { parsePyJson } from 'camoufox/dist/pycompat.js';
import { configJson } from 'camoufox/dist/utils.js';
import { createRealGpu, register } from './index.js';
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
  test('hooks both launch events on the plugin bus', () => {
    const events = new EventEmitter();
    register({}, { events, log: () => {} });
    expect(events.listenerCount('browser:launch-options')).toBe(1);
    expect(events.listenerCount('browser:launching')).toBe(1);
  });
});
