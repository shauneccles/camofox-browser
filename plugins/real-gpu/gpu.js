// What the real-gpu guard decides, and the identity's WebGL made to fit the driver. No I/O here (probe.js reads).
import { parsePyJson, PyFloat } from 'camoufox/dist/pycompat.js';
import { configJson } from 'camoufox/dist/utils.js';

// MAX_* values a page cannot hold the driver to: hints (MAX_ELEMENTS_*) and the sync timeouts WebGL fixes itself.
// They stay as the recorded device has them.
export const LIMIT_HINTS = new Set(['MAX_ELEMENTS_VERTICES', 'MAX_ELEMENTS_INDICES', 'MAX_SERVER_WAIT_TIMEOUT', 'MAX_CLIENT_WAIT_TIMEOUT_WEBGL']);

const D3D12 = /^D3D12 \((.+)\)$/;
// Software rasterizers a D3D12 or GL renderer string can name. WARP is D3D12's own ("Microsoft Basic Render Driver").
const SOFTWARE = /llvmpipe|softpipe|lavapipe|swrast|SwiftShader|Basic Render|WARP/i;

/** Mesa's GLX reading (glx-probe.py): D3D12, on a hardware adapter Mesa calls accelerated. */
export function glxVerdict(glx) {
  if (!glx || glx.error) return { ok: false, reason: glx?.error || 'no GLX reading' };
  const m = D3D12.exec(glx.renderer || '');
  if (!m) return { ok: false, reason: 'GL renderer "' + glx.renderer + '" is not D3D12' };
  if (SOFTWARE.test(m[1])) return { ok: false, reason: 'D3D12 adapter "' + m[1] + '" is a software rasterizer' };
  if (glx.accelerated !== true) return { ok: false, reason: 'D3D12 renderer "' + glx.renderer + '" is not accelerated' };
  return { ok: true, adapter: m[1] };
}

/** The browser's own reading (probe.js PAGE_PROBE): WebGL 1 and 2, both on the renderer GLX reported. */
export function webglVerdict(probe, glx) {
  if (!probe || probe.error) return { ok: false, reason: probe?.error || 'no WebGL reading' };
  for (const ver of ['webgl', 'webgl2']) {
    const r = probe[ver];
    if (!r) return { ok: false, reason: 'no WebGL (' + ver + ') on d3d12' };
    if (r.renderer !== glx?.renderer) return { ok: false, reason: ver + ' renders on ' + r.renderer + ', GLX on ' + glx?.renderer };
  }
  return { ok: true };
}

/**
 * The GL strings the adapter's own Linux driver would report, for Mesa's force_gl_vendor and force_gl_renderer, so
 * Firefox names the real GPU. Only NVIDIA's are known ("<name>/PCIe/SSE2" from "NVIDIA Corporation"); for any other
 * adapter this is null and the guard refuses rather than invent a name.
 */
export function linuxDriverNames(adapter) {
  if (!/^NVIDIA /.test(adapter || '')) return null;
  return { vendor: 'NVIDIA Corporation', renderer: adapter + '/PCIe/SSE2' };
}

const num = (v) => Number(v);
const like = (old, value) => (old instanceof PyFloat ? new PyFloat(value) : value);
const show = (v) => JSON.stringify(Array.isArray(v) ? v.map(num) : num(v));

/**
 * Make the identity's WebGL claims ones the driver honours, in place. For each context: a limit (MAX_*, an ALIASED_*
 * range) above the driver's comes down to it, MIN_PROGRAM_TEXEL_OFFSET below it comes up, an extension the driver
 * lacks is dropped and a shader precision it does not have is replaced by its own. Everything else (the names, values
 * under the driver's, LIMIT_HINTS) stays as the recorded device has it. Returns { config, changes }.
 */
export function clampWebgl(config, probe) {
  const changes = [];
  for (const [prefix, ver] of [['webGl', 'webgl'], ['webGl2', 'webgl2']]) {
    const driver = probe?.[ver];
    const params = config[prefix + ':parameters'];
    if (!driver || !params) continue;
    for (const [pname, claimed] of Object.entries(params)) {
      const r = driver.params[pname];
      if (!r || LIMIT_HINTS.has(r.name)) continue;
      let next = claimed;
      if (r.name === 'MIN_PROGRAM_TEXEL_OFFSET') {
        if (num(claimed) < r.value) next = like(claimed, r.value);
      } else if (/^MAX_|^ALIASED_/.test(r.name)) {
        if (Array.isArray(claimed) && Array.isArray(r.value) && claimed.length === r.value.length) {
          // A range [low, high] stays inside the driver's; a pair of maxima (MAX_VIEWPORT_DIMS) comes down each.
          const range = /_RANGE$/.test(r.name);
          const fitted = claimed.map((c, i) => (range && i === 0 ? (num(c) < r.value[0] ? like(c, r.value[0]) : c) : (num(c) > r.value[i] ? like(c, r.value[i]) : c)));
          if (fitted.some((c, i) => c !== claimed[i])) next = fitted;
        } else if (typeof r.value === 'number' && num(claimed) > r.value) {
          next = like(claimed, r.value);
        }
      }
      if (next !== claimed) {
        params[pname] = next;
        changes.push(ver + ' ' + r.name + ' ' + show(claimed) + ' -> ' + show(next));
      }
    }
    const ext = config[prefix + ':supportedExtensions'];
    if (Array.isArray(ext)) {
      const kept = ext.filter((e) => driver.extensions.includes(e));
      for (const e of ext) if (!kept.includes(e)) changes.push(ver + ' extension ' + e + ' dropped');
      config[prefix + ':supportedExtensions'] = kept;
    }
    const prec = config[prefix + ':shaderPrecisionFormats'];
    if (prec) {
      for (const [key, f] of Object.entries(prec)) {
        const d = driver.precision[key];
        if (d && (num(f.rangeMin) !== d.rangeMin || num(f.rangeMax) !== d.rangeMax || num(f.precision) !== d.precision)) {
          prec[key] = { ...d };
          changes.push(ver + ' precision ' + key + ' ' + JSON.stringify(f) + ' -> ' + JSON.stringify(d));
        }
      }
    }
  }
  return { config, changes };
}

const CHUNK = /^CAMOU_CONFIG_(\d+)$/;
const chunkKeys = (env) => Object.keys(env).filter((k) => CHUNK.test(k)).sort((a, b) => Number(CHUNK.exec(a)[1]) - Number(CHUNK.exec(b)[1]));

/** The CAMOU_CONFIG camoufox put in a launch's env, read as camoufox reads JSON (big integers and floats kept). */
export function readCamouConfig(env) {
  const keys = chunkKeys(env);
  if (!keys.length) return null;
  return parsePyJson(keys.map((k) => env[k]).join(''));
}

/** Put the config back into the env as camoufox's getEnvVars does on Linux: 32767-code-point chunks from CAMOU_CONFIG_1. */
export function writeCamouConfig(env, config) {
  for (const k of chunkKeys(env)) delete env[k];
  const points = Array.from(configJson(config));
  for (let i = 0, n = 1; i < points.length; i += 32767, n++) env['CAMOU_CONFIG_' + n] = points.slice(i, i + 32767).join('');
  return env;
}
