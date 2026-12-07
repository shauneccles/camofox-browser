import { describe, test, expect } from '@jest/globals';
import { probeEnv, webglProbe } from './probe.js';

describe('probeEnv', () => {
  const browserEnv = { PATH: '/usr/bin', HOME: '/home/u', TMPDIR: '/tmp', LIBGL_ALWAYS_SOFTWARE: '1', LD_LIBRARY_PATH: '/opt/gl', CAMOFOX_ACCESS_KEY: 'k', PROXY_PASSWORD: 'p', GITHUB_TOKEN: 't' };

  test("the probes see what the browser will, so a setting that keeps the browser off d3d12 keeps them off it too", () => {
    const env = probeEnv(browserEnv, ':7');
    expect(env.LIBGL_ALWAYS_SOFTWARE).toBe('1');
    expect(env.LD_LIBRARY_PATH).toBe('/opt/gl');
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', TMPDIR: '/tmp', DISPLAY: ':7', GALLIUM_DRIVER: 'd3d12' });
  });

  test('no name is forced, so the readings are the driver own', () => {
    const env = probeEnv({ ...browserEnv, force_gl_vendor: 'NVIDIA Corporation', force_gl_renderer: 'X', MESA_D3D12_DEFAULT_ADAPTER_NAME: 'Y' }, ':7');
    for (const k of ['force_gl_vendor', 'force_gl_renderer', 'MESA_D3D12_DEFAULT_ADAPTER_NAME']) expect(env).not.toHaveProperty(k);
  });

  test('secrets stay out of the throwaway browser, and it plays no sound', () => {
    const env = probeEnv(browserEnv, ':7');
    for (const k of ['CAMOFOX_ACCESS_KEY', 'PROXY_PASSWORD', 'GITHUB_TOKEN']) expect(env).not.toHaveProperty(k);
    expect(env.PULSE_SERVER).toBe('unix:/nonexistent/pulse');
  });
});

describe('webglProbe deadline', () => {
  const fakeBrowser = (log) => ({
    newPage: async () => ({ goto: async () => {}, addScriptTag: async () => {}, evaluate: async () => JSON.stringify({ webgl: null, webgl2: null }) }),
    close: async () => { log.push('closed'); },
  });
  const later = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));

  test('a browser that finishes launching after the deadline is closed, not left running', async () => {
    const log = [];
    const result = await webglProbe({ env: {}, display: ':7', executablePath: '/x', timeoutMs: 50, launch: () => later(200, fakeBrowser(log)) });
    expect(result.error).toMatch(/timed out after 50 ms/);
    await later(300);
    expect(log).toEqual(['closed']);
  });

  test('a browser that launched in time is closed once, after its reading', async () => {
    const log = [];
    const result = await webglProbe({ env: {}, display: ':7', executablePath: '/x', timeoutMs: 1000, launch: async () => fakeBrowser(log) });
    expect(result).toEqual({ webgl: null, webgl2: null });
    expect(log).toEqual(['closed']);
  });
});
