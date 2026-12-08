import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchServer } from '../../lib/launcher.js';
import { loadConfig } from '../../lib/config.js';
import { createClient } from '../helpers/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function waitForServer(port, proc) {
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error('server exited ' + proc.exitCode);
    try { if ((await fetch(`http://localhost:${port}/health`)).ok) return; } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server on ${port} did not start`);
}

// What the page's own origin may do: Firefox's local network permissions, and two Juggler sets to deny beside a grant.
const QUERY = `(async () => {
  const q = (name) => navigator.permissions.query({ name }).then((p) => p.state, (e) => 'error: ' + e.message);
  return { loopback: await q('loopback-network'), local: await q('local-network'), geolocation: await q('geolocation') };
})()`;

describe('a profile granted local network access for one origin', () => {
  let site; let sitePort; let server; let port; const logs = [];
  const client = (userId) => { const c = createClient(`http://localhost:${port}`); c.userId = userId; return c; };

  beforeAll(async () => {
    site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>site</title>'); });
    sitePort = await new Promise((r) => site.listen(0, '127.0.0.1', () => r(site.address().port)));
    port = Math.floor(4100 + Math.random() * 800);
    server = launchServer({
      pluginDir: path.resolve(__dirname, '../..'),
      port,
      env: {
        ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false',
        CAMOFOX_PROFILE_PERMISSIONS: JSON.stringify({ 'perm-e2e': { [`http://127.0.0.1:${sitePort}`]: ['local-network-access'] } }),
      },
      log: { info: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    await waitForServer(port, server);
  }, 90000);

  afterAll(async () => {
    server?.kill('SIGKILL');
    site?.close();
  });

  test('has it there, with geolocation denied beside it', async () => {
    const c = client('perm-e2e');
    try {
      const tab = await c.createTab(`http://127.0.0.1:${sitePort}/`, { retries: 0 });
      expect((await c.evaluate(tab.tabId, QUERY)).result).toEqual({ loopback: 'granted', local: 'granted', geolocation: 'denied' });
    } finally {
      await c.cleanup();
    }
  }, 60000);

  test('is asked as before on any other origin', async () => {
    const c = client('perm-e2e');
    try {
      const tab = await c.createTab(`http://localhost:${sitePort}/`, { retries: 0 });
      expect((await c.evaluate(tab.tabId, QUERY)).result).toEqual({ loopback: 'prompt', local: 'prompt', geolocation: 'prompt' });
    } finally {
      await c.cleanup();
    }
  }, 60000);

  test('leaves another profile asked as before on that origin', async () => {
    const c = client('perm-e2e-other');
    try {
      const tab = await c.createTab(`http://127.0.0.1:${sitePort}/`, { retries: 0 });
      expect((await c.evaluate(tab.tabId, QUERY)).result).toEqual({ loopback: 'prompt', local: 'prompt', geolocation: 'prompt' });
    } finally {
      await c.cleanup();
    }
  }, 60000);
});

test('a permissions config that does not parse stops the server', async () => {
  const port = Math.floor(4100 + Math.random() * 800);
  const out = [];
  const proc = launchServer({
    pluginDir: path.resolve(__dirname, '../..'),
    port,
    env: { ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', CAMOFOX_PROFILE_PERMISSIONS: JSON.stringify({ p: { 'https://tenant.example.com/sites/x': ['local-network-access'] } }) },
    log: { info: (m) => out.push(m), error: (m) => out.push(m) },
  });
  const code = await new Promise((r) => { if (proc.exitCode !== null) r(proc.exitCode); else proc.on('exit', r); });
  expect(code).not.toBe(0);
  expect(out.join('\n')).toContain('profile permissions config');
}, 30000);
