// The two readings of the real renderer, each with GALLIUM_DRIVER=d3d12 and no forced names, on the display the browser
// is about to use: Mesa's own GL strings through GLX (glx-probe.py, glxinfo -B's two lines), and WebGL as this
// Camoufox binary reports it with no identity applied and the renderer unsanitized. Neither depends on the identity a
// launch will claim, so neither can be fooled by it.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// What both probes run with: the environment the browser will get (a setting there that keeps Mesa off d3d12, such as
// LIBGL_ALWAYS_SOFTWARE, keeps the probes off it too), on its display, with GALLIUM_DRIVER=d3d12 and no forced name,
// and without the server's secrets or a sound server.
const FORCED = ['force_gl_vendor', 'force_gl_renderer', 'MESA_D3D12_DEFAULT_ADAPTER_NAME'];
const SECRET = /KEY|TOKEN|SECRET|PASSWORD/i;
export function probeEnv(env, display) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !FORCED.includes(k) && !SECRET.test(k)) out[k] = v;
  return { ...out, PULSE_SERVER: 'unix:/nonexistent/pulse', DISPLAY: display, GALLIUM_DRIVER: 'd3d12' };
}

export function glxProbe({ env, display, timeoutMs = 20000 }) {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-I', path.join(HERE, 'glx-probe.py')], { env: probeEnv(env, display), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: 'glx probe did not start: ' + e.message }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out.trim().split('\n').pop() || 'null');
        if (parsed && typeof parsed === 'object') return resolve(parsed);
      } catch { /* fall through */ }
      // Xlib's error report ends in serial numbers; the lines before them say what failed.
      const said = err.trim().split('\n').map((l) => l.trim()).filter((l) => l && !/serial number|opcode|Value in failed/i.test(l));
      resolve({ error: 'glx probe ' + (signal ? 'killed (' + signal + ')' : 'exited ' + code) + ': ' + said.slice(0, 2).join(' | ') });
    });
  });
}

// Runs in the page's own world (an inserted script), so typed arrays need no Xray; the result comes back as a string.
export const PAGE_PROBE = String.raw`(() => {
  const out = {};
  const C = WebGL2RenderingContext;
  const NAME = /^[A-Z0-9_]+$/;
  for (const ver of ['webgl', 'webgl2']) {
    const gl = document.createElement('canvas').getContext(ver);
    if (!gl) { out[ver] = null; continue; }
    const extensions = gl.getSupportedExtensions() || [];
    const pnames = new Map();
    for (const k of Object.keys(C)) if (NAME.test(k) && typeof C[k] === 'number') pnames.set(C[k], k);
    for (const e of extensions) { const o = gl.getExtension(e); if (o) for (const k in o) if (NAME.test(k) && typeof o[k] === 'number' && !pnames.has(o[k])) pnames.set(o[k], k); }
    const params = {};
    for (const [num, name] of pnames) {
      while (gl.getError()) ;
      let v;
      try { v = gl.getParameter(num); } catch (e) { continue; }
      if (gl.getError() !== gl.NO_ERROR || v === null || v === undefined) continue;
      if (typeof v === 'object' && !ArrayBuffer.isView(v)) continue;
      params[num] = { name, value: ArrayBuffer.isView(v) ? Array.from(v) : v };
    }
    const precision = {};
    for (const s of [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER]) for (const t of [gl.LOW_FLOAT, gl.MEDIUM_FLOAT, gl.HIGH_FLOAT, gl.LOW_INT, gl.MEDIUM_INT, gl.HIGH_INT]) {
      const f = gl.getShaderPrecisionFormat(s, t);
      if (f) precision[s + ',' + t] = { rangeMin: f.rangeMin, rangeMax: f.rangeMax, precision: f.precision };
    }
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out[ver] = { vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null, renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null, extensions, params, precision };
  }
  return JSON.stringify(out);
})()`;

// A launch that finishes after the deadline is closed as soon as it does: Promise.race does not cancel it, and a
// throwaway browser left running on every slow start would pile up.
export async function webglProbe({ env, display, executablePath, timeoutMs = 60000, launch }) {
  const start = launch ?? (async (options) => (await import('playwright-core')).firefox.launch(options));
  let exe = executablePath;
  if (!exe) {
    try { exe = (await import('camoufox/dist/pkgman.js')).launchPath(); } catch (e) { return { error: 'webgl probe: no Camoufox binary: ' + e.message.split('\n')[0] }; }
  }
  let late = false;
  let browser = null;
  const work = (async () => {
    const b = await start({
      executablePath: exe,
      headless: false,
      env: probeEnv(env, display),
      firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.sanitize-unmasked-renderer': false },
      timeout: timeoutMs,
    });
    if (late) { await b.close().catch(() => {}); return null; }
    browser = b;
    const page = await b.newPage();
    await page.goto('about:blank');
    await page.addScriptTag({ content: 'document.documentElement.dataset.gpuProbe = ' + PAGE_PROBE + ';' });
    return JSON.parse(await page.evaluate(() => document.documentElement.dataset.gpuProbe));
  })();
  work.catch(() => {});
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('webgl probe timed out after ' + timeoutMs + ' ms')), timeoutMs); })]);
  } catch (e) {
    return { error: 'webgl probe: ' + e.message.split('\n')[0] };
  } finally {
    clearTimeout(timer);
    late = true;
    await browser?.close().catch(() => {});
  }
}
