import { describe, test, expect, afterEach } from '@jest/globals';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

import { TOOL_NAMES, runTool, adaptResponse, buildRequest } from '../../lib/mcp-tool-contracts.mjs';
import { createServer, serveStdio, decodeTaskId } from '../../mcp/lib/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SKILL_MD = join(ROOT, 'mcp/skills/camofox-browser/SKILL.md');
const BASE = 'http://localhost:9377';
const CTX = { userId: 'u1', sessionKey: 'default' };
const CONFIG = { apiKey: '', accessKey: '', cookiesDir: '/tmp/cookies', port: 9377 };
const originalFetch = globalThis.fetch;
const open = [];

afterEach(async () => {
  globalThis.fetch = originalFetch;
  while (open.length) await open.pop().close();
});

function stubFetch(body) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => JSON.stringify(body),
      json: async () => body,
      arrayBuffer: async () => Buffer.from(JSON.stringify(body)),
    };
  };
  return calls;
}

async function connect(clientOptions = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createServer({ baseUrl: BASE, config: CONFIG, ctx: CTX }), { transport: serverSide });
  const client = new Client({ name: 'protocol-test', version: '0' }, clientOptions);
  await client.connect(clientSide);
  open.push(client, handle);
  return client;
}

describe('MCP server protocol', () => {
  test('lists every TOOL_DEFS tool on 2026-07-28', async () => {
    const client = await connect({ versionNegotiation: { mode: 'auto' } });
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  test('lists every tool on an older protocol', async () => {
    const client = await connect({ versionNegotiation: { mode: 'legacy' } });
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  test("a call reaches runTool and returns adaptResponse's content", async () => {
    const body = { tabs: [{ tabId: 't1', url: 'https://example.com/' }] };
    const calls = stubFetch(body);
    const { spec, payload } = await runTool('camofox_list_tabs', {}, CTX, BASE, CONFIG);
    calls.length = 0;
    const client = await connect({ versionNegotiation: { mode: 'auto' } });
    const result = await client.callTool({ name: 'camofox_list_tabs', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual(adaptResponse(spec, payload));
    expect(calls.map((c) => c.url)).toEqual([expect.stringContaining('userId=u1')]);
  });

  test('skills/list returns camofox-browser with a sha256 manifest', async () => {
    const client = await connect({ versionNegotiation: { mode: 'auto' } });
    const skills = new SkillsClient(client);
    const { skills: listed } = await skills.list();
    expect(listed.map((s) => s.frontmatter.name)).toEqual(['camofox-browser']);
    const digest = 'sha256:' + createHash('sha256').update(readFileSync(SKILL_MD)).digest('hex');
    expect(listed[0].resources).toEqual(
      expect.arrayContaining([expect.objectContaining({ uri: 'skill://camofox-browser/SKILL.md', digest })])
    );
    const read = await skills.read(listed[0]);
    expect(Buffer.from(read.bytes).equals(readFileSync(SKILL_MD))).toBe(true);
  });

  test('resources/read serves SKILL.md', async () => {
    const client = await connect({ versionNegotiation: { mode: 'auto' } });
    const { contents } = await client.readResource({ uri: 'skill://camofox-browser/SKILL.md' });
    expect(contents[0].text.startsWith('---\nname: camofox-browser\n')).toBe(true);
  });
});

const TASKS = 'io.modelcontextprotocol/tasks';

function routeFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const req = { method: (init.method || 'GET').toUpperCase(), path: u.pathname + u.search, body: init.body };
    const route = routes.find((r) => r.method === req.method && (r.path === undefined || r.path === req.path));
    if (!route) throw new Error(`no route for ${req.method} ${req.path}`);
    const { status = 200, body } = route.respond(req);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => JSON.stringify(body),
      json: async () => body,
      arrayBuffer: async () => Buffer.from(JSON.stringify(body)),
    };
  };
}

function sequence(...bodies) {
  let i = 0;
  return () => bodies[Math.min(i++, bodies.length - 1)];
}

async function rawSession({ tasks = true, config = CONFIG } = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createServer({ baseUrl: BASE, config, ctx: CTX }), { transport: serverSide });
  open.push(handle);
  const pending = new Map();
  let next = 1;
  clientSide.onmessage = (m) => {
    if (m.id !== undefined && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  await clientSide.start();
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
    'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { [TASKS]: {} } } : {},
  };
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = next++;
      pending.set(id, resolve);
      clientSide.send({ jsonrpc: '2.0', id, method, params: { ...params, _meta: envelope } });
    });
  await rpc('server/discover');
  return rpc;
}

async function legacySession() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createServer({ baseUrl: BASE, config: CONFIG, ctx: CTX }), { transport: serverSide });
  open.push(handle);
  const pending = new Map();
  let next = 1;
  clientSide.onmessage = (m) => {
    if (m.id !== undefined && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  await clientSide.start();
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = next++;
      pending.set(id, resolve);
      clientSide.send({ jsonrpc: '2.0', id, method, params });
    });
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '0' } });
  expect(init.result.protocolVersion).toBe('2025-11-25');
  await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return rpc;
}

function runAdapter(mcpDir) {
  return spawnSync(process.execPath, [join(mcpDir, 'server.mjs')], {
    input: '',
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CAMOFOX_BASE_URL: 'http://localhost:1' },
  });
}

const longEvaluate = { name: 'camofox_evaluate', arguments: { tabId: 't1', expression: 'x', timeoutMs: 60000 } };
const started = { method: 'POST', path: '/tabs/t1/evaluate', respond: () => ({ status: 202, body: { jobId: 'j1', state: 'running' } }) };
const done = { ok: true, jobId: 'j1', state: 'done', result: 7, elapsedMs: 5 };

describe('MCP tasks for a long evaluate', () => {
  test('a client offering tasks gets a task for a long evaluate', async () => {
    routeFetch([started]);
    const rpc = await rawSession();
    const { result } = await rpc('tools/call', longEvaluate);
    expect(result).toMatchObject({ resultType: 'task', status: 'working', ttlMs: 60000 + 900000, pollIntervalMs: 5000 });
    expect(typeof result.createdAt).toBe('string');
    expect(result.taskId.length).toBeLessThanOrEqual(128);
    expect(result.taskId).toMatch(/^[!-~]+$/);
    expect(decodeTaskId(result.taskId)).toEqual({ tabId: 't1', jobId: 'j1', userId: 'u1', createdAt: Date.parse(result.createdAt), ttlMs: 960000 });
  });

  test("tasks/get maps running to working and done to completed with adaptResponse's content", async () => {
    routeFetch([
      started,
      { method: 'GET', path: '/tabs/t1/evaluate/j1?userId=u1&waitMs=1000', respond: sequence({ body: { jobId: 'j1', state: 'running', elapsedMs: 1 } }, { body: done }) },
    ]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const first = await rpc('tasks/get', { taskId: task.taskId });
    expect(first.result).toMatchObject({ resultType: 'complete', taskId: task.taskId, status: 'working' });
    const second = await rpc('tasks/get', { taskId: task.taskId });
    expect(second.result).toMatchObject({ resultType: 'complete', status: 'completed' });
    expect(second.result.result.content).toEqual(adaptResponse(buildRequest('camofox_evaluate', { tabId: 't1', expression: 'x' }, CTX), done));
  });

  test('timeout and error complete with isError', async () => {
    const view = sequence(
      { body: { jobId: 'j1', state: 'timeout', code: 'evaluate_timeout', tabKept: true } },
      { body: { jobId: 'j1', state: 'error', error: 'boom' } }
    );
    routeFetch([started, { method: 'GET', respond: view }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const timedOut = (await rpc('tasks/get', { taskId: task.taskId })).result;
    expect(timedOut.status).toBe('completed');
    expect(timedOut.result.isError).toBe(true);
    expect(timedOut.result.content[0].text).toMatch(/504: .*evaluate_timeout/);
    const failed = (await rpc('tasks/get', { taskId: task.taskId })).result;
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0].text).toMatch(/500: .*boom/);
  });

  test('a 404 job_not_found is failed', async () => {
    routeFetch([started, { method: 'GET', respond: () => ({ status: 404, body: { error: 'Evaluate job not found', code: 'job_not_found' } }) }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const { result } = await rpc('tasks/get', { taskId: task.taskId });
    expect(result.status).toBe('failed');
    expect(result.error.message).toMatch(/job_not_found/);
  });

  test('a garbled id is -32602', async () => {
    const rpc = await rawSession();
    const { error } = await rpc('tasks/get', { taskId: 'nonsense' });
    expect(error.code).toBe(-32602);
  });

  test('a task id naming a profile outside CAMOFOX_MCP_USER_IDS is refused', async () => {
    const calls = [];
    routeFetch([{ method: 'GET', respond: (r) => { calls.push(r.path); return { body: done }; } }]);
    const rpc = await rawSession();
    const { error } = await rpc('tasks/get', { taskId: 't1:j1:1:kn4:someone-else' });
    expect(error.code).toBe(-32602);
    expect(calls).toEqual([]);
  });

  test('a task id with URL delimiters in its tab or job id is refused', async () => {
    const calls = [];
    routeFetch([{ method: 'GET', respond: (r) => { calls.push(r.path); return { body: done }; } }]);
    const rpc = await rawSession();
    for (const taskId of ['t1:j1?userId=victim#:1:kn4:u1', 't1/../x:j1:1:kn4:u1', 't1:j1%3F:1:kn4:u1']) {
      const { error } = await rpc('tasks/get', { taskId });
      expect(error?.code).toBe(-32602);
    }
    expect(calls).toEqual([]);
  });

  test("a second server instance answers tasks/get for the first one's id", async () => {
    routeFetch([started, { method: 'GET', path: '/tabs/t1/evaluate/j1?userId=u1&waitMs=1000', respond: () => ({ body: done }) }]);
    const first = await rawSession();
    const { result: task } = await first('tools/call', longEvaluate);
    const second = await rawSession();
    const { result } = await second('tasks/get', { taskId: task.taskId });
    expect(result.status).toBe('completed');
  });

  test('a client not offering tasks gets the result in the call', async () => {
    routeFetch([started, { method: 'GET', path: '/tabs/t1/evaluate/j1?userId=u1&waitMs=60000', respond: () => ({ body: done }) }]);
    const rpc = await rawSession({ tasks: false });
    const { result } = await rpc('tools/call', longEvaluate);
    expect(result.resultType).not.toBe('task');
    expect(result.content).toEqual(adaptResponse(buildRequest('camofox_evaluate', { tabId: 't1', expression: 'x' }, CTX), done));
  });

  test('a short evaluate never makes a task', async () => {
    routeFetch([{ method: 'POST', path: '/tabs/t1/evaluate', respond: () => ({ body: { ok: true, result: 3 } }) }]);
    const rpc = await rawSession();
    const { result } = await rpc('tools/call', { name: 'camofox_evaluate', arguments: { tabId: 't1', expression: 'x' } });
    expect(result.resultType).not.toBe('task');
    expect(JSON.parse(result.content[0].text).result).toBe(3);
  });

  test('a long evaluate on an older protocol gets the result in the call', async () => {
    routeFetch([started, { method: 'GET', path: '/tabs/t1/evaluate/j1?userId=u1&waitMs=60000', respond: () => ({ body: done }) }]);
    const rpc = await legacySession();
    const { result } = await rpc('tools/call', longEvaluate);
    expect(result.resultType).not.toBe('task');
    expect(result.content).toEqual(adaptResponse(buildRequest('camofox_evaluate', { tabId: 't1', expression: 'x' }, CTX), done));
  });

  test('an older-protocol request carrying the tasks extension in _meta still gets the result in the call', async () => {
    routeFetch([started, { method: 'GET', path: '/tabs/t1/evaluate/j1?userId=u1&waitMs=60000', respond: () => ({ body: done }) }]);
    const rpc = await legacySession();
    const { result } = await rpc('tools/call', {
      ...longEvaluate,
      _meta: { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS]: {} } } },
    });
    expect(result.resultType).not.toBe('task');
    expect(result.content).toBeDefined();
  });

  test('tasks/get keeps the createdAt and ttlMs of the task it created', async () => {
    routeFetch([
      started,
      { method: 'GET', respond: sequence({ body: { ...done, elapsedMs: 40000 } }, { body: { ...done, elapsedMs: 40000 } }) },
    ]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    await new Promise((r) => setTimeout(r, 20));
    const first = (await rpc('tasks/get', { taskId: task.taskId })).result;
    await new Promise((r) => setTimeout(r, 20));
    const second = (await rpc('tasks/get', { taskId: task.taskId })).result;
    expect(first.createdAt).toBe(task.createdAt);
    expect(second.createdAt).toBe(task.createdAt);
    expect(first.ttlMs).toBe(task.ttlMs);
  });

  test('tasks/cancel cancels the job and answers cancelled', async () => {
    const seen = [];
    routeFetch([started, { method: 'DELETE', respond: (r) => { seen.push(r.path); return { body: { jobId: 'j1', state: 'cancelled', elapsedMs: 3 } }; } }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const { result } = await rpc('tasks/cancel', { taskId: task.taskId });
    expect(result).toMatchObject({ taskId: task.taskId, status: 'cancelled', createdAt: task.createdAt, ttlMs: task.ttlMs });
    expect(seen).toEqual(['/tabs/t1/evaluate/j1?userId=u1']);
  });

  test('tasks/cancel on a finished job is -32602', async () => {
    routeFetch([started, { method: 'DELETE', respond: () => ({ body: done }) }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const { error } = await rpc('tasks/cancel', { taskId: task.taskId });
    expect(error.code).toBe(-32602);
    expect(error.message).toMatch(/already finished/);
  });

  test('tasks/get maps cancelled', async () => {
    routeFetch([started, { method: 'GET', respond: () => ({ body: { jobId: 'j1', state: 'cancelled', elapsedMs: 3 } }) }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    expect((await rpc('tasks/get', { taskId: task.taskId })).result.status).toBe('cancelled');
  });

  test('a working task carries a status message', async () => {
    routeFetch([started, { method: 'GET', respond: () => ({ body: { jobId: 'j1', state: 'running', elapsedMs: 12400 } }) }]);
    const rpc = await rawSession();
    const { result: task } = await rpc('tools/call', longEvaluate);
    const { result } = await rpc('tasks/get', { taskId: task.taskId });
    expect(result.status).toBe('working');
    expect(result.statusMessage).toBe('camofox_evaluate running 12 s of 60 s on tab t1; keep the tab open until it finishes');
  });
});

describe('MCP adapter start-up', () => {
  test('a broken install reports its real error; a missing SDK still gets the install hint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'camofox-mcp-start-'));
    try {
      cpSync(join(ROOT, 'mcp'), join(dir, 'bare'), { recursive: true, filter: (p) => !p.includes('node_modules') });
      const bare = runAdapter(join(dir, 'bare'));
      expect(bare.status).not.toBe(0);
      expect(bare.stderr).toMatch(/@modelcontextprotocol\/server is not installed/);

      cpSync(join(dir, 'bare'), join(dir, 'broken'), { recursive: true });
      symlinkSync(join(ROOT, 'node_modules'), join(dir, 'broken', 'node_modules'));
      rmSync(join(dir, 'broken', 'skills'), { recursive: true });
      const broken = runAdapter(join(dir, 'broken'));
      expect(broken.status).not.toBe(0);
      expect(broken.stderr).not.toMatch(/is not installed/);
      expect(broken.stderr).toMatch(/skills/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
