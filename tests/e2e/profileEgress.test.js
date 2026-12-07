import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchServer } from '../../lib/launcher.js';
import { loadConfig } from '../../lib/config.js';
import { createClient } from '../helpers/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE = 'http://egress-e2e.test';

// An HTTP proxy that is also the only server for egress-e2e.test, a name nothing else resolves: a page of that site
// loads only through this proxy. It takes one login, answers 407 to any other, and logs what reaches it.
function egressProxy(password) {
  const seen = [];
  const sockets = new Set();
  const want = 'Basic ' + Buffer.from('egress-user:' + password).toString('base64');
  const page = (p) => p.startsWith('/rtc')
    ? '<!doctype html><title>rtc</title><iframe id="f" src="about:blank"></iframe>'
    : '<!doctype html><title>via egress</title><p>served through the egress</p>';
  const server = net.createServer((c) => {
    sockets.add(c); c.on('close', () => sockets.delete(c));
    let buf = '';
    c.on('error', () => {});
    c.on('data', (d) => {
      buf += d;
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.slice(0, end); buf = buf.slice(end + 4);
      const [method, target] = head.split('\r\n')[0].split(' ');
      const auth = (head.match(/^proxy-authorization: *(.*)$/im) || [])[1] || null;
      seen.push({ method, target, auth: auth === want ? 'ok' : auth ? 'wrong' : 'none' });
      if (auth !== want) return c.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="egress"\r\nContent-Length: 0\r\n\r\n');
      if (method === 'CONNECT' || !target.startsWith(SITE + '/')) return c.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      const body = page(target.slice(SITE.length));
      c.write(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen, sockets })));
}

// The egress goes away: no new connection is taken, and the open ones (the browser keeps them alive) drop.
async function closeAll(proxy) {
  const closed = new Promise((r) => proxy.server.close(r));
  for (const s of proxy.sockets) s.destroy();
  await closed;
}

async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function waitForServer(port, proc) {
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error('server exited ' + proc.exitCode);
    try { if ((await fetch(`http://localhost:${port}/health`)).ok) return; } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server on ${port} did not start`);
}

const userDir = (root, userId) => path.join(root, crypto.createHash('sha256').update(userId).digest('hex').slice(0, 32));

// What ICE gathers in 4 s, with no ICE server (nothing is sent), in this document or in its about:blank frame.
const GATHER = (where) => `(async () => {
  const w = ${where === 'frame' ? "document.getElementById('f').contentWindow" : 'window'};
  const pc = new w.RTCPeerConnection({ iceServers: [] });
  const found = [];
  pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) found.push(e.candidate.candidate); };
  pc.createDataChannel('x');
  await pc.setLocalDescription(await pc.createOffer());
  const end = Date.now() + 4000;
  while (pc.iceGatheringState !== 'complete' && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  pc.close();
  return found;
})()`;

describe('a profile mapped to an egress', () => {
  let server; let port; let profileDir; let good; let refusing; let flaky; const logs = [];
  const client = (userId) => { const c = createClient(`http://localhost:${port}`); c.userId = userId; return c; };
  const status = async (p) => { try { await p; return 'ok'; } catch (err) { return `${err.status} ${err.data?.code} ${err.message}`; } };

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-egress-'));
    [good, refusing, flaky] = await Promise.all([egressProxy('pw'), egressProxy('another-pw'), egressProxy('pw')]);
    // Made from this host before it was mapped: its storage has no egress record.
    fs.mkdirSync(userDir(profileDir, 'egress-old'), { recursive: true });
    fs.writeFileSync(path.join(userDir(profileDir, 'egress-old'), 'storage-state.json'), '{"cookies":[],"origins":[]}');
    const egress = (p) => ({ server: `http://127.0.0.1:${p}`, username: 'egress-user', passwordEnv: 'EGRESS_E2E_PW' });
    port = Math.floor(4100 + Math.random() * 800);
    server = launchServer({
      pluginDir: path.resolve(__dirname, '../..'),
      port,
      env: {
        ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', CAMOFOX_PROFILE_DIR: profileDir,
        CAMOFOX_EGRESS: JSON.stringify({ good: egress(good.port), refusing: egress(refusing.port), dead: egress(await closedPort()), flaky: egress(flaky.port) }),
        CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'egress-e2e': 'good', 'egress-badauth': 'refusing', 'egress-dead': 'dead', 'egress-flaky': 'flaky', 'egress-old': 'good' }),
        CAMOFOX_HOME_IP_USERS: 'agent-profile,client-*',
        EGRESS_E2E_PW: 'pw',
      },
      log: { info: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    await waitForServer(port, server);
  }, 90000);

  afterAll(async () => {
    server?.kill('SIGKILL');
    for (const p of [good, refusing, flaky]) p?.server.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  test('loads its pages through the egress, with the login, while an unmapped profile goes direct', async () => {
    const mapped = client('egress-e2e');
    const tab = await mapped.createTab(SITE + '/whoami', { retries: 0 });
    expect((await mapped.evaluate(tab.tabId, 'document.title')).result).toBe('via egress');
    expect(good.seen.filter((r) => r.method === 'GET' && r.auth === 'ok').map((r) => r.target)).toContain(SITE + '/whoami');
    expect(JSON.parse(fs.readFileSync(path.join(userDir(profileDir, 'egress-e2e'), 'egress.json'), 'utf8')).egress).toBe('good');

    const before = good.seen.length + flaky.seen.length;
    const unmapped = client('egress-none-' + crypto.randomUUID());
    const t2 = await unmapped.createTab(null, { retries: 0 });
    const nav = await status(unmapped.navigate(t2.tabId, SITE + '/whoami'));
    expect(nav).toMatch(/NS_ERROR_UNKNOWN_HOST/);
    expect(good.seen.length + flaky.seen.length).toBe(before);
  }, 60000);

  test('is refused a session when its egress is unreachable, naming the profile and the egress', async () => {
    const out = await status(client('egress-dead').createTab(SITE + '/whoami', { retries: 0 }));
    expect(out).toMatch(/^503 egress_unreachable .*egress-dead.*"dead"/);
  });

  test('is refused a session when its egress answers 407', async () => {
    const out = await status(client('egress-badauth').createTab(SITE + '/whoami', { retries: 0 }));
    expect(out).toMatch(/^503 egress_auth_refused .*egress-badauth.*"refusing".*407/);
    expect(refusing.seen.filter((r) => r.method === 'GET')).toEqual([]);
  });

  test('whose egress dies mid-session gets a proxy error, never a direct lookup', async () => {
    const c = client('egress-flaky');
    const tab = await c.createTab(SITE + '/whoami', { retries: 0 });
    expect((await c.evaluate(tab.tabId, 'document.title')).result).toBe('via egress');
    await closeAll(flaky);
    const nav = await status(c.navigate(tab.tabId, SITE + '/whoami?after'));
    expect(nav).toMatch(/NS_ERROR_PROXY|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_RESET/);
    expect(nav).not.toMatch(/NS_ERROR_UNKNOWN_HOST/);
  }, 60000);

  test('gathers no WebRTC candidate in its documents or in an about:blank frame; an unmapped profile still does', async () => {
    const mapped = client('egress-e2e');
    const tab = await mapped.createTab(SITE + '/rtc', { retries: 0 });
    expect((await mapped.evaluate(tab.tabId, GATHER('page'))).result).toEqual([]);
    expect((await mapped.evaluate(tab.tabId, GATHER('frame'))).result).toEqual([]);
    const home = client('egress-none-' + crypto.randomUUID());
    const t2 = await home.createTab(null, { retries: 0 });
    expect((await home.evaluate(t2.tabId, GATHER('page'))).result.length).toBeGreaterThan(0);
  }, 60000);

  test('made at home before it was mapped is refused its egress while its storage lasts', async () => {
    const out = await status(client('egress-old').createTab(SITE + '/whoami', { retries: 0 }));
    expect(out).toMatch(/^409 egress_changed .*egress-old.*this host's own address.*"good"/);
  });
});

test('a profile made through an egress is refused on this host\'s own address once nothing is mapped, while its storage lasts', async () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-egress-'));
  fs.mkdirSync(userDir(profileDir, 'egress-gone'), { recursive: true });
  fs.writeFileSync(path.join(userDir(profileDir, 'egress-gone'), 'egress.json'), JSON.stringify({ userId: 'egress-gone', egress: 'good', boundAt: '2026-11-28T00:00:00.000Z' }));
  const port = Math.floor(4100 + Math.random() * 800);
  const proc = launchServer({
    pluginDir: path.resolve(__dirname, '../..'),
    port,
    env: { ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', CAMOFOX_PROFILE_DIR: profileDir, CAMOFOX_HOME_IP_USERS: 'agent-profile,client-*' },
    log: { info: () => {}, error: () => {} },
  });
  try {
    await waitForServer(port, proc);
    const client = (userId) => { const c = createClient(`http://localhost:${port}`); c.userId = userId; return c; };
    const status = async (p) => { try { await p; return 'ok'; } catch (err) { return `${err.status} ${err.data?.code} ${err.message}`; } };
    expect(await status(client('egress-gone').createTab(null, { retries: 0 }))).toMatch(/^409 egress_changed .*egress-gone.*egress "good".*this host's own address/);
    expect(await status(client('egress-none-' + crypto.randomUUID()).createTab(null, { retries: 0 }))).toBe('ok');
  } finally {
    proc.kill('SIGKILL');
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}, 90000);

test('a server mapping a profile bound to this host\'s own address does not start', async () => {
  const out = [];
  const proc = launchServer({
    pluginDir: path.resolve(__dirname, '../..'),
    port: Math.floor(4100 + Math.random() * 800),
    env: {
      ...loadConfig().serverEnv,
      CAMOFOX_EGRESS: JSON.stringify({ good: { server: 'http://127.0.0.1:9', username: 'egress-user', passwordEnv: 'EGRESS_E2E_PW' } }),
      CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'client-prod': 'good' }),
      CAMOFOX_HOME_IP_USERS: 'agent-profile,client-*',
      EGRESS_E2E_PW: 'pw',
    },
    log: { info: (m) => out.push(m), error: (m) => out.push(m) },
  });
  const code = await new Promise((r) => proc.on('exit', r));
  expect(code).not.toBe(0);
  expect(out.join('\n')).toMatch(/client-prod.*CAMOFOX_HOME_IP_USERS: client-\*/);
}, 30000);
