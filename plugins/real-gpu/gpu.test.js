import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect } from '@jest/globals';
import { parsePyJson } from 'camoufox/dist/pycompat.js';
import { configJson } from 'camoufox/dist/utils.js';
import { glxVerdict, webglVerdict, linuxDriverNames, clampWebgl, readCamouConfig, writeCamouConfig, LIMIT_HINTS } from './gpu.js';

// Fixtures are real readings (2026-11-28, Camoufox 158.0.1-beta.41, Mesa 26.0.8, WSL2 on an RTX 3080 Ti):
// d3d12-rtx3080ti.json and d3d12-no-dxg.json are probe.js's two readings with d3d12 working and with /dev/dxg hidden;
// gtx980-linux-webgl.json is the WebGL identity camoufox builds for that GPU (fpgen's one Linux record for
// "NVIDIA GeForce GTX 980, or similar", which is what Firefox calls an RTX 3080 Ti).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(HERE, 'fixtures', name), 'utf8');
const d3d12 = JSON.parse(fixture('d3d12-rtx3080ti.json'));
const noDxg = JSON.parse(fixture('d3d12-no-dxg.json'));
const claimed = () => parsePyJson(fixture('gtx980-linux-webgl.json'));

describe('glxVerdict', () => {
  test('Mesa d3d12 on the NVIDIA adapter, accelerated, passes and names the adapter', () => {
    expect(glxVerdict(d3d12.glx)).toEqual({ ok: true, adapter: 'NVIDIA GeForce RTX 3080 Ti' });
  });
  test('a GLX probe that failed (d3d12 unavailable) is refused with its error', () => {
    const v = glxVerdict(noDxg.glx);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/glx probe exited 1: glx: failed to create drisw screen/);
  });
  test('llvmpipe is refused', () => {
    const v = glxVerdict({ vendor: 'Mesa', renderer: 'llvmpipe (LLVM 21.1.8, 256 bits)', direct: true, accelerated: false });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/not D3D12/);
  });
  test('D3D12 on WARP, the software adapter, is refused whatever it says of acceleration', () => {
    expect(glxVerdict({ renderer: 'D3D12 (Microsoft Basic Render Driver)', accelerated: false }).ok).toBe(false);
    expect(glxVerdict({ renderer: 'D3D12 (Microsoft Basic Render Driver)', accelerated: true }).ok).toBe(false);
  });
  test('a D3D12 renderer Mesa does not call accelerated is refused', () => {
    const v = glxVerdict({ renderer: 'D3D12 (NVIDIA GeForce RTX 3080 Ti)', accelerated: false });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/not accelerated/);
  });
});

describe('webglVerdict', () => {
  test('WebGL 1 and 2 on the same D3D12 renderer as GLX pass', () => {
    expect(webglVerdict(d3d12.webgl, d3d12.glx)).toEqual({ ok: true });
  });
  test('no WebGL (d3d12 unavailable) is refused', () => {
    const v = webglVerdict(noDxg.webgl, d3d12.glx);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/no WebGL/);
  });
  test('a WebGL renderer other than the GLX one is refused', () => {
    const probe = JSON.parse(JSON.stringify(d3d12.webgl));
    probe.webgl2.renderer = 'llvmpipe (LLVM 21.1.8, 256 bits)';
    expect(webglVerdict(probe, d3d12.glx)).toEqual({ ok: false, reason: expect.stringMatching(/webgl2 renders on llvmpipe/) });
  });
  test('a probe error is refused with it', () => {
    expect(webglVerdict({ error: 'webgl probe: timed out' }, d3d12.glx)).toEqual({ ok: false, reason: 'webgl probe: timed out' });
  });
});

describe('linuxDriverNames', () => {
  test("an NVIDIA adapter gets the strings NVIDIA's Linux driver reports for it", () => {
    expect(linuxDriverNames('NVIDIA GeForce RTX 3080 Ti')).toEqual({ vendor: 'NVIDIA Corporation', renderer: 'NVIDIA GeForce RTX 3080 Ti/PCIe/SSE2' });
  });
  test('any other adapter has no names, so the guard refuses rather than invent them', () => {
    expect(linuxDriverNames('AMD Radeon RX 6800 XT')).toBeNull();
    expect(linuxDriverNames('Intel(R) UHD Graphics 770')).toBeNull();
  });
});

// The driver's value for a pname in one context, from the probe.
const real = (ver, pname) => d3d12.webgl[ver].params[pname].value;
const hi = (v) => (Array.isArray(v) ? v[v.length - 1] : v);

describe('clampWebgl', () => {
  test('before: the identity claims limits the d3d12 driver refuses (what the canary found)', () => {
    const c = claimed();
    expect(c['webGl:parameters']['3379']).toBe(32768);
    expect(real('webgl', '3379')).toBe(16384);
    expect(c['webGl2:parameters']['36183']).toBe(32);
    expect(real('webgl2', '36183')).toBe(8);
  });

  test('after: no claimed limit is above what the driver honours, in either context', () => {
    const { config } = clampWebgl(claimed(), d3d12.webgl);
    for (const [prefix, ver] of [['webGl', 'webgl'], ['webGl2', 'webgl2']]) {
      for (const [pname, value] of Object.entries(config[prefix + ':parameters'])) {
        const r = d3d12.webgl[ver].params[pname];
        if (!r || LIMIT_HINTS.has(r.name) || !/^(MAX_|ALIASED_)/.test(r.name)) continue;
        expect([r.name, hi(value) <= hi(r.value)]).toEqual([r.name, true]);
        if (Array.isArray(value)) expect([r.name, value[0] >= r.value[0]]).toEqual([r.name, true]);
      }
    }
    expect(config['webGl:parameters']['3379']).toBe(16384);
    expect(config['webGl2:parameters']['32883']).toBe(2048);
    expect(config['webGl2:parameters']['36183']).toBe(8);
    expect(config['webGl:parameters']['33901']).toEqual([1, 255]);
  });

  test('values under the driver, hints and the names are left as the record has them', () => {
    const before = claimed();
    const { config } = clampWebgl(claimed(), d3d12.webgl);
    expect(config['webGl:parameters']['36347']).toBe(1024); // MAX_VERTEX_UNIFORM_VECTORS: the driver allows 4088
    expect(config['webGl2:parameters']['33000']).toBe(before['webGl2:parameters']['33000']); // MAX_ELEMENTS_VERTICES, a hint
    expect(config['webGl2:parameters']['37137']).toBe(before['webGl2:parameters']['37137']); // MAX_SERVER_WAIT_TIMEOUT
    expect(config['webGl:vendor']).toBe('NVIDIA Corporation');
    expect(config['webGl:renderer']).toBe('NVIDIA GeForce GTX 980, or similar');
    expect(config['webGl:supportedExtensions']).toEqual(before['webGl:supportedExtensions']);
    expect(config['webGl2:shaderPrecisionFormats']).toEqual(before['webGl2:shaderPrecisionFormats']);
  });

  test('every change is reported by context and name', () => {
    const { changes } = clampWebgl(claimed(), d3d12.webgl);
    expect(changes).toContain('webgl2 MAX_SAMPLES 32 -> 8');
    expect(changes).toContain('webgl MAX_TEXTURE_SIZE 32768 -> 16384');
    expect(changes.length).toBe(15);
  });

  test('an extension or precision the driver lacks is not claimed', () => {
    const c = claimed();
    c['webGl2:supportedExtensions'] = [...c['webGl2:supportedExtensions'], 'WEBGL_multi_draw'];
    c['webGl:shaderPrecisionFormats']['35632,36338'] = { rangeMin: 15, rangeMax: 15, precision: 10 };
    const { config, changes } = clampWebgl(c, d3d12.webgl);
    expect(config['webGl2:supportedExtensions']).not.toContain('WEBGL_multi_draw');
    expect(config['webGl:shaderPrecisionFormats']['35632,36338']).toEqual(d3d12.webgl.webgl.precision['35632,36338']);
    expect(changes).toContain('webgl2 extension WEBGL_multi_draw dropped');
  });
});

describe('readCamouConfig / writeCamouConfig', () => {
  // As camoufox's getEnvVars hands it over on Linux: Python-compatible JSON in 32767-code-point chunks.
  const envFor = (cfg) => {
    const s = configJson(cfg);
    const env = { PATH: '/usr/bin', CAMOU_CONFIG_9: 'stale' };
    delete env.CAMOU_CONFIG_9;
    for (let i = 0, n = 1; i < s.length; i += 32767, n++) env['CAMOU_CONFIG_' + n] = s.slice(i, i + 32767);
    return env;
  };
  const big = () => ({ ...claimed(), 'fonts': Array.from({ length: 4000 }, (_, i) => 'Font ' + i), 'navigator.userAgent': 'Mozilla/5.0 (X11; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0' });

  test('a config read from the env is the one written, numbers as camoufox wrote them', () => {
    const env = envFor(big());
    expect(Object.keys(env).filter((k) => k.startsWith('CAMOU_CONFIG_')).length).toBeGreaterThan(1);
    const cfg = readCamouConfig(env);
    expect(cfg['webGl2:parameters']['37137']).toBe(claimed()['webGl2:parameters']['37137']);
    expect(cfg.fonts.length).toBe(4000);
  });

  test('writing a smaller config leaves no stale chunk and touches no other key', () => {
    const env = envFor(big());
    const cfg = readCamouConfig(env);
    cfg.fonts = ['Font 0'];
    writeCamouConfig(env, cfg);
    const keys = Object.keys(env).filter((k) => k.startsWith('CAMOU_CONFIG_'));
    expect(keys).toEqual(['CAMOU_CONFIG_1']);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.CAMOU_CONFIG_1).toBe(configJson(cfg));
    expect(readCamouConfig(env)['webGl2:parameters']['37137']).toBe(claimed()['webGl2:parameters']['37137']);
    // MAX_SERVER_WAIT_TIMEOUT is past 2**53: the browser gets fpgen's own digits back, not a rounded JS number.
    expect(env.CAMOU_CONFIG_1).toContain('"37137":1.8446744073709552e+19');
    expect(env.CAMOU_CONFIG_1).toContain('"36183":32');
  });

  test('no config in the env reads as null', () => {
    expect(readCamouConfig({ PATH: '/usr/bin' })).toBeNull();
  });
});
