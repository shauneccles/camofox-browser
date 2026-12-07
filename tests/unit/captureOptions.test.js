import { test, expect } from '@jest/globals';
import { parseTabViewport, parseScreenshotOptions, CAPTURE_CAPABILITIES, captureCapabilities } from '../../lib/capture-options.js';

test('parseTabViewport accepts viewport and scale', () => {
  const r = parseTabViewport({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  expect(r).toEqual({ ok: true, viewport: { width: 1440, height: 1000 }, scale: 2, colorScheme: null });
});

test('parseTabViewport treats absent options as unchanged', () => {
  expect(parseTabViewport({ userId: 'u' })).toEqual({ ok: true, viewport: null, scale: null, colorScheme: null });
});

test('parseTabViewport accepts a colour scheme', () => {
  const r = parseTabViewport({ colorScheme: 'dark' });
  expect(r.ok).toBe(true);
  expect(r.colorScheme).toBe('dark');
  expect(r.viewport).toBeNull();
});

test.each([
  [{ viewport: { width: 99, height: 500 } }],
  [{ viewport: { width: 500, height: 4001 } }],
  [{ deviceScaleFactor: 0.5 }],
  [{ deviceScaleFactor: 5 }],
  [{ viewport: { width: 500.5, height: 500 } }],
  [{ colorScheme: 'sepia' }],
])('parseTabViewport rejects %j', (body) => {
  const r = parseTabViewport(body);
  expect(r.ok).toBe(false);
  expect(typeof r.error).toBe('string');
});

test('parseScreenshotOptions parses clip, style, animations and caret', () => {
  const r = parseScreenshotOptions({ clip: '10,20,300,400', style: 'a{b:c}', animations: 'disabled', caret: 'hide' });
  expect(r).toEqual({
    ok: true,
    options: { clip: { x: 10, y: 20, width: 300, height: 400 }, style: 'a{b:c}', animations: 'disabled', caret: 'hide' },
  });
});

test('parseScreenshotOptions returns no options for an empty query', () => {
  expect(parseScreenshotOptions({})).toEqual({ ok: true, options: {} });
});

test.each([
  [{ clip: '1,2,3' }],
  [{ clip: '0,0,0,10' }],
  [{ clip: '-1,0,5,5' }],
  [{ animations: 'allow' }],
  [{ caret: 'show' }],
  [{ style: 'x'.repeat(20001) }],
  [{ clip: '0,0,5,5', fullPage: 'true' }],
])('parseScreenshotOptions rejects %j', (q) => {
  const r = parseScreenshotOptions(q);
  expect(r.ok).toBe(false);
  expect(typeof r.error).toBe('string');
});

test('CAPTURE_CAPABILITIES lists every option the server accepts', () => {
  expect([...CAPTURE_CAPABILITIES].sort()).toEqual([
    'screenshot-animations', 'screenshot-caret', 'screenshot-clip', 'screenshot-style',
    'tab-color-scheme', 'tab-scale', 'tab-viewport',
  ]);
  expect(Object.isFrozen(CAPTURE_CAPABILITIES)).toBe(true);
});

test('captureCapabilities lists everything when the shim is installed', () => {
  expect(captureCapabilities(true)).toEqual([...CAPTURE_CAPABILITIES]);
});

test('captureCapabilities drops tab-viewport and tab-scale without the shim', () => {
  const caps = captureCapabilities(false);
  expect(caps).not.toContain('tab-viewport');
  expect(caps).not.toContain('tab-scale');
  expect(caps).toEqual(expect.arrayContaining(['tab-color-scheme', 'screenshot-clip']));
});
