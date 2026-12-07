/** Parsing for the per-tab viewport, scale, colour scheme and screenshot capture options. */

const isInt = (n) => Number.isInteger(n);
const MAX_STYLE = 20000;

export const CAPTURE_CAPABILITIES = Object.freeze([
  'tab-viewport',
  'tab-scale',
  'tab-color-scheme',
  'screenshot-clip',
  'screenshot-style',
  'screenshot-animations',
  'screenshot-caret',
]);

// Size and scale ride on the transport shim; without it the server must not claim them.
export const captureCapabilities = (shimInstalled) =>
  CAPTURE_CAPABILITIES.filter((c) => shimInstalled || (c !== 'tab-viewport' && c !== 'tab-scale'));

const fail = (error) => ({ ok: false, error });

export function parseTabViewport(body) {
  const b = body ?? {};
  let viewport = null;
  if (b.viewport !== undefined) {
    const { width, height } = b.viewport ?? {};
    // Same 100..4000 bounds as POST /tabs/:id/viewport.
    if (![width, height].every((n) => isInt(n) && n >= 100 && n <= 4000)) {
      return fail('viewport width and height must be integers from 100 to 4000');
    }
    viewport = { width, height };
  }
  let scale = null;
  if (b.deviceScaleFactor !== undefined) {
    const s = b.deviceScaleFactor;
    if (typeof s !== 'number' || !Number.isFinite(s) || s < 1 || s > 4) {
      return fail('deviceScaleFactor must be a number from 1 to 4');
    }
    scale = s;
  }
  let colorScheme = null;
  if (b.colorScheme !== undefined) {
    if (b.colorScheme !== 'light' && b.colorScheme !== 'dark') {
      return fail("colorScheme must be 'light' or 'dark'");
    }
    colorScheme = b.colorScheme;
  }
  return { ok: true, viewport, scale, colorScheme };
}

export function parseScreenshotOptions(query) {
  const q = query ?? {};
  const options = {};
  if (q.clip !== undefined) {
    const parts = String(q.clip).split(',');
    const [x, y, width, height] = parts.map((p) => (p.trim() === '' ? NaN : Number(p)));
    if (parts.length !== 4 || ![x, y, width, height].every(Number.isFinite)) {
      return fail('clip must be four numbers: x,y,width,height');
    }
    if (width <= 0 || height <= 0) return fail('clip width and height must be above 0');
    if (x < 0 || y < 0) return fail('clip x and y must not be negative');
    if (String(q.fullPage) === 'true') return fail('clip cannot be combined with fullPage=true');
    options.clip = { x, y, width, height };
  }
  if (q.style !== undefined) {
    if (typeof q.style !== 'string') return fail('style must be a string');
    if (q.style.length > MAX_STYLE) return fail(`style must be at most ${MAX_STYLE} characters`);
    options.style = q.style;
  }
  if (q.animations !== undefined) {
    if (q.animations !== 'disabled') return fail("animations must be 'disabled'");
    options.animations = 'disabled';
  }
  if (q.caret !== undefined) {
    if (q.caret !== 'hide') return fail("caret must be 'hide'");
    options.caret = 'hide';
  }
  return { ok: true, options };
}
