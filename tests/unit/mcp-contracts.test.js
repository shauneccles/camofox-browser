/**
 * Mock-HTTP contract tests for the shared tool contract module
 * (lib/mcp-tool-contracts.mjs).
 *
 * These tests are the "1:1 compatibility is verifiable" guard the reviewer
 * asked for: every tool's REST route, method, body shape, auth header, and
 * response decoding is asserted against a mock REST server. Because plugin.ts
 * (OpenClaw) and mcp/server.mjs both call the same runTool()/adaptResponse(),
 * passing these tests proves both hosts issue identical REST traffic.
 *
 * No network: globalThis.fetch is swapped per-test.
 */

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  TOOL_DEFS,
  TOOL_NAMES,
  buildRequest,
  buildCookieRequest,
  fetchSpec,
  runTool,
  adaptResponse,
  authHeaders,
  startEvaluateJob,
  pollEvaluateJob,
  cancelEvaluateJob,
} from '../../lib/mcp-tool-contracts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = 'http://localhost:9377';
const CTX = { userId: 'u1', sessionKey: 'default' };
const cfg = (overrides = {}) => ({
  apiKey: 'API-KEY',
  accessKey: 'ACCESS-KEY',
  cookiesDir: '/tmp/cookies',
  ...overrides,
});

// --- Minimal fetch mock -----------------------------------------------------
const originalFetch = globalThis.fetch;

function makeResponse(res) {
  const status = res.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => (res.headers ? res.headers[k.toLowerCase()] ?? null : null),
    },
    async text() {
      return typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {});
    },
    async json() {
      return typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
    },
    async arrayBuffer() {
      return res.buffer ?? Buffer.from(res.body ?? '');
    },
  };
}

function installFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const rawHeaders = init.headers || {};
    const headers = rawHeaders instanceof Headers
      ? Object.fromEntries(rawHeaders.entries())
      : { ...rawHeaders };
    const req = {
      path: `${u.pathname}${u.search}`,
      method: (init.method || 'GET').toUpperCase(),
      headers,
      body: init.body,
    };
    const route = routes.find((r) => r.match(req));
    if (!route) {
      throw new Error(`no mock route for ${req.method} ${req.path}`);
    }
    return makeResponse(await route.respond(req));
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// --- Schema sanity ----------------------------------------------------------
describe('TOOL_DEFS', () => {
  test('exposes exactly 32 tools', () => {
    expect(TOOL_DEFS).toHaveLength(32);
  });

  test('click accepts coordinates and semantic preconditions', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'camofox_click').inputSchema;
    expect(schema.required).toEqual(['tabId']);
    expect(schema.properties.coordinates.required).toEqual(['x', 'y']);
    expect(schema.properties.expected_role.type).toBe('string');
    expect(schema.properties.expected_accessible_name.type).toBe('string');
  });

  test('snapshot exposes an optional annotateScreenshot boolean', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'camofox_snapshot').inputSchema;
    expect(schema.properties.annotateScreenshot.type).toBe('boolean');
  });

  test('upload requires tabId + path and accepts a string or an array of paths', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'camofox_upload').inputSchema;
    expect(schema.required).toEqual(['tabId', 'path']);
    expect(schema.properties.path.anyOf).toEqual([
      { type: 'string' },
      { type: 'array', items: { type: 'string' }, minItems: 1 },
    ]);
    expect(Object.keys(schema.properties)).toEqual(['tabId', 'path', 'ref', 'selector', 'timeout', 'userId', 'sessionKey']);
  });

  test('type exposes the optional mode and delay of the REST route', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'camofox_type').inputSchema;
    expect(schema.properties.mode.enum).toEqual(['fill', 'keyboard']);
    expect(schema.properties.delay.type).toBe('number');
    expect(schema.required).toEqual(['tabId', 'text']);
  });

  test('type forwards mode and delay to the REST body', () => {
    const spec = buildRequest('camofox_type', { tabId: 't1', text: 'hi', mode: 'keyboard', delay: 80 }, CTX);
    expect(spec.body).toEqual({ text: 'hi', mode: 'keyboard', delay: 80, userId: 'u1' });
  });

  test('screenshot exposes an optional fullPage boolean', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'camofox_screenshot').inputSchema;
    expect(schema.properties.fullPage.type).toBe('boolean');
    expect(schema.required).toEqual(['tabId']);
  });

  test('every def has a unique name and a valid JSON-Schema object', () => {
    const names = TOOL_DEFS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of TOOL_DEFS) {
      expect(t.inputSchema.type).toBe('object');
      expect(Array.isArray(t.inputSchema.required)).toBe(true);
    }
  });
});

// --- buildRequest: per-tool REST contract (source of truth assertions) -------
describe('buildRequest', () => {
  test.each([
    ['camofox_create_tab', { url: 'https://x.com' }, { method: 'POST', path: '/tabs', auth: 'accessKey', kind: 'json' }],
    ['camofox_snapshot', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true', auth: 'accessKey', kind: 'snapshot' }],
    ['camofox_snapshot', { tabId: 't1', offset: 40 }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true&offset=40', auth: 'accessKey', kind: 'snapshot' }],
    ['camofox_click', { tabId: 't1', ref: 'e1' }, { method: 'POST', path: '/tabs/t1/click', auth: 'accessKey', kind: 'json' }],
    ['camofox_type', { tabId: 't1', text: 'hi', pressEnter: true }, { method: 'POST', path: '/tabs/t1/type', auth: 'accessKey', kind: 'json' }],
    ['camofox_navigate', { tabId: 't1', url: 'https://y.com' }, { method: 'POST', path: '/tabs/t1/navigate', auth: 'accessKey', kind: 'json' }],
    ['camofox_scroll', { tabId: 't1', direction: 'down', amount: 200 }, { method: 'POST', path: '/tabs/t1/scroll', auth: 'accessKey', kind: 'json' }],
    ['camofox_upload', { tabId: 't1', path: '/uploads/a.pdf', ref: 'e3' }, { method: 'POST', path: '/tabs/t1/upload', auth: 'accessKey', kind: 'json' }],
    ['camofox_screenshot', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1', auth: 'accessKey', kind: 'image' }],
    ['camofox_screenshot', { tabId: 't1', fullPage: true }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1&fullPage=true', auth: 'accessKey', kind: 'image' }],
    ['camofox_screenshot', { tabId: 't1', fullPage: false }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1', auth: 'accessKey', kind: 'image' }],
    ['camofox_close_tab', { tabId: 't1' }, { method: 'DELETE', path: '/tabs/t1?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_evaluate', { tabId: 't1', expression: '1+1' }, { method: 'POST', path: '/tabs/t1/evaluate', auth: 'accessKey', kind: 'json' }],
    ['camofox_list_tabs', {}, { method: 'GET', path: '/tabs?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_activate', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/activate', auth: 'accessKey', kind: 'json' }],
    ['camofox_sign_in', {}, { method: 'PUT', path: '/sessions/u1/keepalive', auth: 'accessKey', kind: 'json' }],
    ['camofox_sign_in', { done: true }, { method: 'DELETE', path: '/sessions/u1/keepalive', auth: 'accessKey', kind: 'json' }],
    ['camofox_ax', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/ax?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_actionables', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/actionables?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_actionables', { tabId: 't1', limit: 50 }, { method: 'GET', path: '/tabs/t1/actionables?userId=u1&limit=50', auth: 'accessKey', kind: 'json' }],
    ['camofox_table_rows', { tabId: 't1', tableId: 'table-0' }, { method: 'GET', path: '/tabs/t1/tables/table-0/rows?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_table_rows', { tabId: 't1', tableId: 'table-0', offset: 20, limit: 10 }, { method: 'GET', path: '/tabs/t1/tables/table-0/rows?userId=u1&offset=20&limit=10', auth: 'accessKey', kind: 'json' }],
    ['camofox_mouse_wheel', { tabId: 't1', ref: 'e1', deltaY: 300 }, { method: 'POST', path: '/tabs/t1/mouse-wheel', auth: 'accessKey', kind: 'json' }],
    ['camofox_drag', { tabId: 't1', start: { x: 1, y: 2 }, end: { x: 3, y: 4 } }, { method: 'POST', path: '/tabs/t1/drag', auth: 'accessKey', kind: 'json' }],
    ['camofox_init_script', { tabId: 't1', script: 'window.x=1' }, { method: 'POST', path: '/tabs/t1/init-script', auth: 'accessKey', kind: 'json' }],
    ['camofox_export_storage_state', {}, { method: 'GET', path: '/sessions/u1/storage_state', auth: 'accessKey', kind: 'json' }],
    ['camofox_import_local_storage', { origins: [{ origin: 'https://x.com', localStorage: [{ name: 'a', value: 'b' }] }] }, { method: 'POST', path: '/sessions/u1/local-storage', auth: 'accessKey', kind: 'json' }],
    ['camofox_back', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/back', auth: 'accessKey', kind: 'json' }],
    ['camofox_forward', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/forward', auth: 'accessKey', kind: 'json' }],
    ['camofox_refresh', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/refresh', auth: 'accessKey', kind: 'json' }],
    ['camofox_press', { tabId: 't1', key: 'Enter' }, { method: 'POST', path: '/tabs/t1/press', auth: 'accessKey', kind: 'json' }],
    ['camofox_select', { tabId: 't1', ref: 'e1', option: 'US' }, { method: 'POST', path: '/tabs/t1/select', auth: 'accessKey', kind: 'json' }],
    ['camofox_viewport', { tabId: 't1', width: 800, height: 600 }, { method: 'POST', path: '/tabs/t1/viewport', auth: 'accessKey', kind: 'json' }],
    ['camofox_wait', { tabId: 't1', timeout: 5000 }, { method: 'POST', path: '/tabs/t1/wait', auth: 'accessKey', kind: 'json' }],
    ['camofox_extract', { tabId: 't1', schema: { type: 'object' } }, { method: 'POST', path: '/tabs/t1/extract', auth: 'accessKey', kind: 'json' }],
    ['camofox_links', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/links?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_links', { tabId: 't1', limit: 10, offset: 20 }, { method: 'GET', path: '/tabs/t1/links?userId=u1&limit=10&offset=20', auth: 'accessKey', kind: 'json' }],
    ['camofox_images', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/images?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['camofox_images', { tabId: 't1', includeData: true, maxBytes: 1000, limit: 5 }, { method: 'GET', path: '/tabs/t1/images?userId=u1&limit=5&includeData=true&maxBytes=1000', auth: 'accessKey', kind: 'json' }],
    ['camofox_snapshot', { tabId: 't1', annotateScreenshot: true }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true&annotateScreenshot=true', auth: 'accessKey', kind: 'snapshot' }],
  ])('%s → %s %s (auth=%s)', (name, args, expected) => {
    const spec = buildRequest(name, args, CTX);
    expect(spec.method).toBe(expected.method);
    expect(spec.path).toBe(expected.path);
    expect(spec.auth).toBe(expected.auth);
    expect(spec.responseKind).toBe(expected.kind);
  });

  test('create_tab body carries url + userId + sessionKey', () => {
    const spec = buildRequest('camofox_create_tab', { url: 'https://x.com' }, CTX);
    expect(spec.body).toEqual({ url: 'https://x.com', userId: 'u1', sessionKey: 'default' });
  });

  test('click/type/navigate/scroll forward all non-routing args + userId in body', () => {
    const spec = buildRequest('camofox_type', { tabId: 't1', ref: 'e2', text: 'hi', pressEnter: true }, CTX);
    expect(spec.body).toEqual({ ref: 'e2', text: 'hi', pressEnter: true, userId: 'u1' });
    expect(spec.body.tabId).toBeUndefined();
  });

  test('upload forwards path/ref/selector/timeout + userId in body', () => {
    const spec = buildRequest(
      'camofox_upload',
      { tabId: 't1', path: ['/uploads/a.pdf', '/uploads/b.png'], selector: 'button.attach', timeout: 5000 },
      CTX
    );
    expect(spec.body).toEqual({
      path: ['/uploads/a.pdf', '/uploads/b.png'],
      selector: 'button.attach',
      timeout: 5000,
      userId: 'u1',
    });
    expect(spec.body.tabId).toBeUndefined();
  });

  test('upload body userId comes from the session context, not tool args', () => {
    const spec = buildRequest('camofox_upload', { tabId: 't1', path: '/uploads/a.pdf', userId: 'other' }, CTX);
    expect(spec.body.userId).toBe('u1');
  });

  test('evaluate body is exactly { userId, expression }', () => {
    const spec = buildRequest('camofox_evaluate', { tabId: 't1', expression: 'document.title' }, CTX);
    expect(spec.body).toEqual({ userId: 'u1', expression: 'document.title' });
  });

  test('evaluate forwards timeoutMs when given', () => {
    const spec = buildRequest('camofox_evaluate', { tabId: 't1', expression: '1', timeoutMs: 60000 }, CTX);
    expect(spec.body).toEqual({ userId: 'u1', expression: '1', timeoutMs: 60000 });
  });

  test('import_cookies is NOT synchronous (must use buildCookieRequest)', () => {
    expect(() => buildRequest('camofox_import_cookies', {}, CTX)).toThrow(/buildCookieRequest/);
  });

  test('unknown tool throws', () => {
    expect(() => buildRequest('camofox_bogus', {}, CTX)).toThrow(/Unknown tool/);
  });
});

// --- authHeaders: accessKey vs apiKey vs none -------------------------------
describe('authHeaders', () => {
  test('accessKey present → Bearer accessKey', () => {
    expect(authHeaders({ auth: 'accessKey' }, cfg())).toEqual({
      Authorization: 'Bearer ACCESS-KEY',
    });
  });
  test('accessKey absent on ungated server → no header (pass-through)', () => {
    expect(authHeaders({ auth: 'accessKey' }, cfg({ accessKey: '' }))).toEqual({});
  });
  test('apiKey → Bearer apiKey', () => {
    expect(authHeaders({ auth: 'apiKey' }, cfg())).toEqual({
      Authorization: 'Bearer API-KEY',
    });
  });
  test('none → empty', () => {
    expect(authHeaders({ auth: 'none' }, cfg())).toEqual({});
  });
});

// --- adaptResponse: content-block shaping -----------------------------------
describe('adaptResponse', () => {
  test('json → single text block', () => {
    const spec = { responseKind: 'json' };
    const c = adaptResponse(spec, { ok: true });
    expect(c).toHaveLength(1);
    expect(c[0].type).toBe('text');
    expect(JSON.parse(c[0].text)).toEqual({ ok: true });
  });
  test('snapshot → text block + screenshot image block', () => {
    const spec = { responseKind: 'snapshot' };
    const c = adaptResponse(spec, { url: 'u', snapshot: 's', screenshot: { data: 'IMG', mimeType: 'image/png' } });
    expect(c).toHaveLength(2);
    expect(c[0].type).toBe('text');
    expect(c[1]).toEqual({ type: 'image', data: 'IMG', mimeType: 'image/png' });
    expect(JSON.parse(c[0].text).screenshot).toBeUndefined();
  });
  test('snapshot without screenshot → text only', () => {
    const c = adaptResponse({ responseKind: 'snapshot' }, { snapshot: 's' });
    expect(c).toHaveLength(1);
  });
  test('image → passes the prebuilt image block through', () => {
    const block = { type: 'image', data: 'IMG', mimeType: 'image/png' };
    expect(adaptResponse({ responseKind: 'image' }, block)).toEqual([block]);
  });
  test('cookie import → surfaces imported count', () => {
    const spec = { responseKind: 'json', meta: { imported: 3, userId: 'u1' } };
    const c = adaptResponse(spec, { ok: true });
    expect(JSON.parse(c[0].text)).toEqual({ imported: 3, userId: 'u1', result: { ok: true } });
  });
});

// --- fetchSpec: wire-level behavior with a mocked REST server ----------------
describe('fetchSpec (mock REST)', () => {
  test('attaches accessKey bearer to an accessKey request', async () => {
    let seen;
    installFetch([
      { match: (r) => r.method === 'POST' && r.path === '/tabs', respond: (r) => { seen = r; return { body: { tabId: 't1' } }; } },
    ]);
    const spec = buildRequest('camofox_create_tab', { url: 'https://x.com' }, CTX);
    await fetchSpec(BASE, spec, cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(JSON.parse(seen.body)).toEqual({ url: 'https://x.com', userId: 'u1', sessionKey: 'default' });
  });

  test('omits Authorization when server has no accessKey', async () => {
    let seen;
    installFetch([{ match: (r) => r.method === 'GET' && r.path === '/tabs?userId=u1', respond: (r) => { seen = r; return { body: [] }; } }]);
    await fetchSpec(BASE, buildRequest('camofox_list_tabs', {}, CTX), cfg({ accessKey: '' }));
    expect(seen.headers.Authorization).toBeUndefined();
  });

  test('throws on non-2xx with status + body', async () => {
    installFetch([{ match: () => true, respond: () => ({ status: 403, body: { error: 'Forbidden' } }) }]);
    await expect(fetchSpec(BASE, buildRequest('camofox_list_tabs', {}, CTX), cfg())).rejects.toThrow(/403/);
  });

  test('screenshot decodes image bytes to a base64 image block', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    installFetch([
      { match: (r) => r.method === 'GET' && r.path === '/tabs/t1/screenshot?userId=u1', respond: () => ({ headers: { 'content-type': 'image/png' }, buffer: pngBytes }) },
    ]);
    const out = await fetchSpec(BASE, buildRequest('camofox_screenshot', { tabId: 't1' }, CTX), cfg());
    expect(out).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(out.data).toBe(pngBytes.toString('base64'));
  });

  test('full-page screenshot sends fullPage=true and decodes the image', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'GET' && r.path === '/tabs/t1/screenshot?userId=u1&fullPage=true',
        respond: (r) => { seen = r; return { headers: { 'content-type': 'image/png' }, buffer: pngBytes }; },
      },
    ]);
    const out = await fetchSpec(BASE, buildRequest('camofox_screenshot', { tabId: 't1', fullPage: true }, CTX), cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(out).toEqual({ type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' });
  });

  test('screenshot that returns JSON (error with 200) is not base64-encoded', async () => {
    installFetch([
      { match: () => true, respond: () => ({ headers: { 'content-type': 'application/json' }, body: { error: 'tab closed' } }) },
    ]);
    await expect(fetchSpec(BASE, buildRequest('camofox_screenshot', { tabId: 't1' }, CTX), cfg())).rejects.toThrow(/Screenshot failed/);
  });
});

// --- runTool end-to-end: a few representative tools -------------------------
describe('camofox_sign_in', () => {
  test('keeps the profile alive for 30 minutes by default, or the minutes asked, and ends it with done', async () => {
    const seen = [];
    installFetch([{ match: () => true, respond: (r) => { seen.push(r); return { body: { ok: true, userId: 'u1', until: '2026-12-06T05:00:00.000Z' } }; } }]);
    await runTool('camofox_sign_in', {}, CTX, BASE, cfg());
    await runTool('camofox_sign_in', { minutes: 10 }, CTX, BASE, cfg());
    await runTool('camofox_sign_in', { tabId: 't9' }, CTX, BASE, cfg());
    await runTool('camofox_sign_in', { done: true }, CTX, BASE, cfg());
    expect(seen.map((r) => [r.method, r.path, r.body ? JSON.parse(r.body) : undefined])).toEqual([
      ['PUT', '/sessions/u1/keepalive', { minutes: 30 }],
      ['PUT', '/sessions/u1/keepalive', { minutes: 10 }],
      ['PUT', '/sessions/u1/keepalive', { minutes: 30, tabId: 't9' }],
      ['DELETE', '/sessions/u1/keepalive', undefined],
    ]);
    expect(seen.every((r) => r.headers.Authorization === 'Bearer ACCESS-KEY')).toBe(true);
  });

  test('the reply names where the person sees the window, when the operator said', async () => {
    installFetch([{ match: () => true, respond: () => ({ body: { ok: true, userId: 'u1', until: '2026-12-06T05:00:00.000Z' } }) }]);
    const viewerUrl = 'http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale';
    const on = await runTool('camofox_sign_in', {}, CTX, BASE, cfg({ viewerUrl }));
    expect(on.payload).toEqual({ ok: true, userId: 'u1', until: '2026-12-06T05:00:00.000Z', viewer: viewerUrl });
    const off = await runTool('camofox_sign_in', {}, CTX, BASE, cfg());
    expect(off.payload).not.toHaveProperty('viewer');
    const done = await runTool('camofox_sign_in', { done: true }, CTX, BASE, cfg({ viewerUrl }));
    expect(done.payload).not.toHaveProperty('viewer');
  });

  test('a profile from CAMOFOX_MCP_USER_IDS is escaped into the path, and an unlisted one refused', async () => {
    let seen;
    installFetch([{ match: () => true, respond: (r) => { seen = r; return { body: { ok: true } }; } }]);
    await runTool('camofox_sign_in', { userId: 'a/../b' }, CTX, BASE, cfg({ allowedUserIds: ['a/../b'] }));
    expect(seen.path).toBe('/sessions/a%2F..%2Fb/keepalive');
    await expect(runTool('camofox_sign_in', { userId: 'other' }, CTX, BASE, cfg())).rejects.toThrow(/CAMOFOX_MCP_USER_IDS/);
  });
});

describe('runTool (end-to-end)', () => {
  test('a per-call userId and sessionKey replace the host defaults and stay out of the body', async () => {
    let seen;
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs/t1/evaluate', respond: (r) => { seen = r; return { body: { ok: true } }; } }]);
    const allowed = cfg({ allowedUserIds: ['shared'] });
    await runTool('camofox_evaluate', { tabId: 't1', expression: '1', userId: 'shared' }, CTX, BASE, allowed);
    expect(JSON.parse(seen.body)).toEqual({ userId: 'shared', expression: '1' });
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs', respond: (r) => { seen = r; return { body: { tabId: 't2' } }; } }]);
    await runTool('camofox_create_tab', { url: 'https://x.com', userId: 'shared', sessionKey: 's2' }, CTX, BASE, allowed);
    expect(JSON.parse(seen.body)).toEqual({ url: 'https://x.com', userId: 'shared', sessionKey: 's2' });
    expect(TOOL_DEFS.every((t) => t.inputSchema.properties.userId && !t.inputSchema.required.includes('userId'))).toBe(true);
  });

  test('a long evaluate starts a server job and waits for it in short polls', async () => {
    const seen = [];
    let polls = 0;
    installFetch([
      { match: (r) => r.method === 'POST' && r.path === '/tabs/t1/evaluate', respond: (r) => { seen.push(JSON.parse(r.body)); return { status: 202, body: { jobId: 'j1', state: 'running' } }; } },
      { match: (r) => r.method === 'GET' && r.path === '/tabs/t1/evaluate/j1?userId=u1&waitMs=60000',
        respond: () => (++polls < 2 ? { body: { jobId: 'j1', state: 'running' } } : { body: { ok: true, jobId: 'j1', state: 'done', result: 7 } }) },
    ]);
    const { payload } = await runTool('camofox_evaluate', { tabId: 't1', expression: 'x', timeoutMs: 600000 }, CTX, BASE, cfg());
    expect(seen[0]).toEqual({ userId: 'u1', expression: 'x', timeoutMs: 600000, async: true });
    expect(payload.result).toBe(7);
    expect(polls).toBe(2);
  });

  test('a long evaluate that times out on the server throws 504 evaluate_timeout', async () => {
    installFetch([
      { match: (r) => r.method === 'POST', respond: () => ({ status: 202, body: { jobId: 'j1', state: 'running' } }) },
      { match: (r) => r.method === 'GET', respond: () => ({ body: { jobId: 'j1', state: 'timeout', code: 'evaluate_timeout', tabKept: true } }) },
    ]);
    await expect(runTool('camofox_evaluate', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg()))
      .rejects.toThrow(/^504: .*evaluate_timeout/);
  });

  test('a job still running past timeoutMs plus grace stops waiting with 504', async () => {
    let now = 1_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      installFetch([
        { match: (r) => r.method === 'POST', respond: () => ({ status: 202, body: { jobId: 'j1', state: 'running' } }) },
        { match: (r) => r.method === 'GET', respond: () => { now += 60000; return { body: { jobId: 'j1', state: 'running' } }; } },
      ]);
      await expect(runTool('camofox_evaluate', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg()))
        .rejects.toThrow(/^504: .*evaluate_timeout.*past its deadline/);
    } finally {
      Date.now = realNow;
    }
  });

  test('a tabId with URL delimiters stays inside its path segment for every tab tool', () => {
    const evil = 'x/../../tabs?userId=victim#';
    const args = { tabId: evil, ref: 'e1', text: 'a', expression: '1', url: 'https://example.com/', key: 'Enter', width: 800, height: 600, schema: {}, script: '1', value: 'v', paths: ['/tmp/f'], tableId: 'table-1', fromX: 0, fromY: 0, toX: 1, toY: 1, deltaY: 1, origins: [] };
    // camofox_sign_in sends its tabId in the body, and the server checks it is a tab of the profile in the path.
    const tabTools = TOOL_DEFS.filter((t) => t.inputSchema.properties.tabId && !['camofox_create_tab', 'camofox_sign_in'].includes(t.name));
    expect(tabTools.length).toBeGreaterThan(20);
    for (const t of tabTools) {
      const { path } = buildRequest(t.name, args, CTX);
      expect([t.name, path.startsWith(`/tabs/${encodeURIComponent(evil)}`)]).toEqual([t.name, true]);
    }
    expect(buildRequest('camofox_sign_in', args, CTX)).toMatchObject({ path: '/sessions/u1/keepalive', body: { tabId: evil } });
  });

  test('a camofox_ax call with a forged tabId cannot reach another profile', async () => {
    const paths = [];
    installFetch([{ match: () => true, respond: (r) => { paths.push(r.path); return { body: {} }; } }]);
    await runTool('camofox_ax', { tabId: 'x/../../tabs?userId=victim#' }, CTX, BASE, cfg());
    expect(paths).toEqual(['/tabs/x%2F..%2F..%2Ftabs%3FuserId%3Dvictim%23/ax?userId=u1']);
  });

  test('close_tab with force asks for force=true, and without it keeps its request', () => {
    expect(buildRequest('camofox_close_tab', { tabId: 't1', force: true }, CTX).path).toBe('/tabs/t1?userId=u1&force=true');
    expect(buildRequest('camofox_close_tab', { tabId: 't1' }, CTX).path).toBe('/tabs/t1?userId=u1');
  });

  test('refresh, back and forward with force send force: true, and without it keep their bodies', () => {
    for (const name of ['camofox_refresh', 'camofox_back', 'camofox_forward']) {
      expect([name, buildRequest(name, { tabId: 't1', force: true }, CTX).body]).toEqual([name, { userId: 'u1', force: true }]);
      expect([name, buildRequest(name, { tabId: 't1' }, CTX).body]).toEqual([name, { userId: 'u1' }]);
    }
    expect(buildRequest('camofox_navigate', { tabId: 't1', url: 'https://x.com/', force: true }, CTX).body).toMatchObject({ force: true });
    for (const name of ['camofox_close_tab', 'camofox_navigate', 'camofox_back', 'camofox_forward', 'camofox_refresh']) {
      expect([name, TOOL_DEFS.find((t) => t.name === name).inputSchema.properties.force?.type]).toEqual([name, 'boolean']);
    }
  });

  test('cancelEvaluateJob sends DELETE /tabs/t1/evaluate/j1?userId=u1 with the ids escaped', async () => {
    const seen = [];
    installFetch([{ match: (r) => r.method === 'DELETE', respond: (r) => { seen.push(r.path); return { body: { jobId: 'j1', state: 'cancelled' } }; } }]);
    expect((await cancelEvaluateJob('t1', 'j1', CTX, BASE, cfg())).state).toBe('cancelled');
    await cancelEvaluateJob('t/1', 'j?1', CTX, BASE, cfg());
    expect(seen).toEqual(['/tabs/t1/evaluate/j1?userId=u1', '/tabs/t%2F1/evaluate/j%3F1?userId=u1']);
  });

  test('startEvaluateJob posts async: true and returns the 202 body', async () => {
    const seen = [];
    installFetch([
      { match: (r) => r.method === 'POST' && r.path === '/tabs/t1/evaluate', respond: (r) => { seen.push(JSON.parse(r.body)); return { status: 202, body: { jobId: 'j1', state: 'running' } }; } },
    ]);
    const { payload } = await startEvaluateJob({ tabId: 't1', expression: 'x', timeoutMs: 600000 }, CTX, BASE, cfg());
    expect(seen).toEqual([{ userId: 'u1', expression: 'x', timeoutMs: 600000, async: true }]);
    expect(payload).toEqual({ jobId: 'j1', state: 'running' });
  });

  test('pollEvaluateJob reads GET /tabs/t1/evaluate/j1?userId=u1&waitMs=1000', async () => {
    installFetch([
      { match: (r) => r.method === 'GET' && r.path === '/tabs/t1/evaluate/j1?userId=u1&waitMs=1000', respond: () => ({ body: { ok: true, jobId: 'j1', state: 'done', result: 7 } }) },
    ]);
    const payload = await pollEvaluateJob('t1', 'j1', CTX, BASE, cfg(), 1000);
    expect(payload.result).toBe(7);
  });

  test('pollEvaluateJob encodes the tab and job ids into the path', async () => {
    const paths = [];
    installFetch([{ match: (r) => r.method === 'GET', respond: (r) => { paths.push(r.path); return { body: { jobId: 'j', state: 'running' } }; } }]);
    await pollEvaluateJob('t1?userId=victim#', 'j/1', CTX, BASE, cfg(), 1000);
    expect(paths).toEqual(['/tabs/t1%3FuserId%3Dvictim%23/evaluate/j%2F1?userId=u1&waitMs=1000']);
  });

  test('a server without jobs answers the start request directly', async () => {
    installFetch([{ match: (r) => r.method === 'POST', respond: () => ({ body: { ok: true, result: 3 } }) }]);
    const { payload } = await runTool('camofox_evaluate', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg());
    expect(payload).toEqual({ ok: true, result: 3 });
  });

  test('a per-call userId outside CAMOFOX_MCP_USER_IDS is refused before any request', async () => {
    installFetch([]);
    await expect(runTool('camofox_evaluate', { tabId: 't1', expression: '1', userId: 'shared' }, CTX, BASE, cfg()))
      .rejects.toThrow(/not in CAMOFOX_MCP_USER_IDS/);
    installFetch([{ match: () => true, respond: () => ({ body: { ok: true } }) }]);
    await expect(runTool('camofox_evaluate', { tabId: 't1', expression: '1', userId: 'u1' }, CTX, BASE, cfg())).resolves.toBeTruthy();
  });

  test('create_tab round-trips through the real REST shape', async () => {
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs', respond: () => ({ body: { tabId: 't9', url: 'https://x.com' } }) }]);
    const { spec, payload } = await runTool('camofox_create_tab', { url: 'https://x.com' }, CTX, BASE, cfg());
    expect(payload).toEqual({ tabId: 't9', url: 'https://x.com' });
    const content = adaptResponse(spec, payload);
    expect(content[0].type).toBe('text');
  });

  test('snapshot splits the embedded screenshot into an image block', async () => {
    installFetch([
      { match: (r) => r.method === 'GET' && r.path.startsWith('/tabs/t1/snapshot'), respond: () => ({ body: { url: 'u', snapshot: 's', screenshot: { data: 'IMG', mimeType: 'image/png' } } }) },
    ]);
    const { spec, payload } = await runTool('camofox_snapshot', { tabId: 't1' }, CTX, BASE, cfg());
    const content = adaptResponse(spec, payload);
    expect(content).toHaveLength(2);
    expect(content[1]).toMatchObject({ type: 'image', data: 'IMG' });
  });

  test('upload POSTs the REST upload body with accessKey bearer', async () => {
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'POST' && r.path === '/tabs/t1/upload',
        respond: (r) => { seen = r; return { body: { ok: true, attached: ['/uploads/a.pdf'], via: 'input' } }; },
      },
    ]);
    const { spec, payload } = await runTool('camofox_upload', { tabId: 't1', path: '/uploads/a.pdf', ref: 'e3' }, CTX, BASE, cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(JSON.parse(seen.body)).toEqual({ path: '/uploads/a.pdf', ref: 'e3', userId: 'u1' });
    expect(JSON.parse(adaptResponse(spec, payload)[0].text)).toEqual({ ok: true, attached: ['/uploads/a.pdf'], via: 'input' });
  });

  test('upload surfaces REST validation errors', async () => {
    installFetch([
      { match: (r) => r.path === '/tabs/t1/upload', respond: () => ({ status: 400, body: { error: 'path resolves outside the upload directory' } }) },
    ]);
    await expect(
      runTool('camofox_upload', { tabId: 't1', path: '/etc/passwd' }, CTX, BASE, cfg())
    ).rejects.toThrow(/400: .*outside the upload directory/);
  });
});

// --- Cookie import: the core contract fix ----------------------------------
// Reviewer: MCP previously POSTed { cookiesPath } but the REST route requires a
// parsed { cookies: [...] } payload. This proves the MCP path now parses the
// Netscape file locally (like OpenClaw) and sends { cookies } + Bearer apiKey.
describe('cookie import contract', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-browser-mcp-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const NETSCAPE = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t9999999999\tsess\tabc123',
    '.other.com\tTRUE\t/\tFALSE\t0\tunwanted\tnope',
  ].join('\n');

  test('parses Netscape locally and sends { cookies } body with apiKey bearer', async () => {
    fs.writeFileSync(path.join(tmpDir, 'cookies.txt'), NETSCAPE);
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'POST' && r.path === '/sessions/u1/cookies',
        respond: (r) => { seen = r; return { body: { ok: true, userId: 'u1', count: 1 } }; },
      },
    ]);
    const { spec, payload } = await runTool(
      'camofox_import_cookies',
      { cookiesPath: 'cookies.txt', domainSuffix: 'example.com' },
      CTX,
      BASE,
      cfg({ cookiesDir: tmpDir })
    );
    // REST route receives the PARSED cookie array, never a path.
    expect(spec.body.cookies).toEqual([
      expect.objectContaining({ name: 'sess', value: 'abc123', domain: '.example.com', httpOnly: true, secure: true }),
    ]);
    expect(spec.body.cookiesPath).toBeUndefined();
    expect(spec.auth).toBe('apiKey');
    expect(seen.headers.Authorization).toBe('Bearer API-KEY');
    expect(JSON.parse(seen.body)).toEqual({ cookies: spec.body.cookies });
    // Response surfaces the parsed count.
    expect(JSON.parse(adaptResponse(spec, payload)[0].text).imported).toBe(1);
  });

  test('throws when CAMOFOX_API_KEY is unset (cookie import disabled)', async () => {
    await expect(
      buildCookieRequest({ cookiesPath: 'cookies.txt' }, CTX, cfg({ apiKey: '' }))
    ).rejects.toThrow(/CAMOFOX_API_KEY/);
  });

  test('rejects cookiesPath outside the cookies directory (path traversal)', async () => {
    await expect(
      buildCookieRequest({ cookiesPath: '../escape.txt' }, CTX, cfg({ cookiesDir: tmpDir }))
    ).rejects.toThrow(/within the cookies directory/);
  });
});

// --- Cross-host equivalence: every tool name resolves via both entry points --
describe('host equivalence', () => {
  test('every tool name is buildable and listed', () => {
    for (const name of TOOL_NAMES) {
      if (name === 'camofox_import_cookies') {
        expect(() => buildRequest(name, {}, CTX)).toThrow(/buildCookieRequest/);
      } else {
        expect(() => buildRequest(name, { tabId: 't1', url: 'u', expression: 'e', text: 'x', direction: 'down' }, CTX)).not.toThrow();
      }
    }
  });
});
