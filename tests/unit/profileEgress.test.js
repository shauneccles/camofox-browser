import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { parseProfileEgress, egressForSession } from '../../lib/profile-egress.js';
import { checkEgressBinding } from '../../lib/egress-binding.js';
import { probeEgress, verifyWebRtcGuard } from '../../lib/egress-probe.js';

const EGRESS = JSON.stringify({ 'vpn-exit-1': { server: 'http://192.0.2.10:8800', username: 'egress-user', passwordEnv: 'EGRESS_PW' } });
const env = (extra = {}) => ({
  CAMOFOX_EGRESS: EGRESS,
  CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'egress-a': 'vpn-exit-1' }),
  CAMOFOX_HOME_IP_USERS: 'agent-profile, user-profile,service-account,client-*,team-*',
  EGRESS_PW: 's3cret',
  ...extra,
});
const refused = (e) => { try { parseProfileEgress(e); } catch (err) { return err.message; } return null; };

describe('the profile egress config', () => {
  test('is off when no profile is mapped', () => {
    expect(parseProfileEgress({})).toBeNull();
    expect(parseProfileEgress({ CAMOFOX_EGRESS: EGRESS })).toBeNull();
  });

  test('maps a profile to its egress, with the password read from the variable it names', () => {
    const cfg = parseProfileEgress(env());
    expect(cfg.profiles.get('egress-a')).toEqual({
      name: 'vpn-exit-1', server: 'http://192.0.2.10:8800', host: '192.0.2.10', port: 8800, username: 'egress-user', password: 's3cret',
    });
    expect(cfg.profiles.has('agent-profile')).toBe(false);
  });

  test.each([
    ['agent-profile', 'agent-profile'],
    ['user-profile', 'user-profile'],
    ['service-account', 'service-account'],
    ['client-prod', 'client-*'],
    ['team-tenant-2', 'team-*'],
  ])('refuses to map %s, a profile bound to this host\'s own address (%s)', (userId, pattern) => {
    const msg = refused(env({ CAMOFOX_PROFILE_EGRESS: JSON.stringify({ [userId]: 'vpn-exit-1' }) }));
    expect(msg).toContain(userId);
    expect(msg).toContain(pattern);
    expect(msg).toContain('CAMOFOX_HOME_IP_USERS');
  });

  test('a pattern matches a prefix only where it ends in *', () => {
    expect(refused(env({ CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'agent-profile-2': 'vpn-exit-1', 'xclient-1': 'vpn-exit-1' }) }))).toBeNull();
  });

  test.each([
    ['an egress it does not define', { CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'egress-a': 'nowhere' }) }, 'nowhere'],
    ['an empty password', { EGRESS_PW: '' }, 'EGRESS_PW'],
    ['a server that is not http', { CAMOFOX_EGRESS: JSON.stringify({ 'vpn-exit-1': { server: 'socks5://h:1', username: 'u', passwordEnv: 'EGRESS_PW' } }) }, 'socks5'],
    ['a server with no port', { CAMOFOX_EGRESS: JSON.stringify({ 'vpn-exit-1': { server: 'http://h', username: 'u', passwordEnv: 'EGRESS_PW' } }) }, 'port'],
    ['credentials in the server URL', { CAMOFOX_EGRESS: JSON.stringify({ 'vpn-exit-1': { server: 'http://u:p@h:1', username: 'u', passwordEnv: 'EGRESS_PW' } }) }, 'passwordEnv'],
    ['JSON that does not parse', { CAMOFOX_PROFILE_EGRESS: '{egress-a: x}' }, 'CAMOFOX_PROFILE_EGRESS'],
    ['a launch proxy as well', { PROXY_HOST: 'gate.example', PROXY_PORT: '7000' }, 'PROXY_'],
  ])('refuses %s', (_what, extra, says) => {
    expect(refused(env(extra))).toContain(says);
  });

  test('no refusal holds the password', () => {
    const egress = (spec) => JSON.stringify({ 'vpn-exit-1': { username: 'u', passwordEnv: 'EGRESS_PW', ...spec } });
    const msgs = [
      refused(env({ CAMOFOX_EGRESS: egress({ server: 'http://h' }) })),
      refused(env({ CAMOFOX_EGRESS: egress({ server: 'http://u:s3cret@h:1' }) })),
      refused(env({ CAMOFOX_EGRESS: egress({ server: 'ftp://h:1' }) })),
      refused(env({ CAMOFOX_PROFILE_EGRESS: JSON.stringify({ 'client-1': 'vpn-exit-1' }) })),
    ];
    expect(msgs.every((m) => m && !m.includes('s3cret'))).toBe(true);
  });

  test('a derived (scaled) session takes its base profile\'s egress', () => {
    const cfg = parseProfileEgress(env());
    expect(egressForSession(cfg, 'egress-a~1920x1024@2', { derived: true })?.name).toBe('vpn-exit-1');
    expect(egressForSession(cfg, 'egress-a~1920x1024@2', { derived: false })).toBeNull();
    expect(egressForSession(cfg, 'egress-a', { derived: false })?.name).toBe('vpn-exit-1');
    expect(egressForSession(null, 'egress-a', { derived: false })).toBeNull();
  });
});

describe('a profile keeps one egress for its life', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'egress-binding-'));
  const userDir = (root, userId) => path.join(root, crypto.createHash('sha256').update(userId).digest('hex').slice(0, 32));
  const code = async (p) => { try { await p; return 'ok'; } catch (err) { return `${err.statusCode} ${err.code}`; } };
  const store = (root, userId) => { fs.mkdirSync(userDir(root, userId), { recursive: true }); fs.writeFileSync(path.join(userDir(root, userId), 'storage-state.json'), '{"cookies":[]}'); };

  test('a new mapped profile is bound to its egress, and keeps it', async () => {
    const root = tmp();
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: 'vpn-exit-1' }))).toBe('ok');
    expect(JSON.parse(fs.readFileSync(path.join(userDir(root, 'egress-a'), 'egress.json'), 'utf8')).egress).toBe('vpn-exit-1');
    store(root, 'egress-a');
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: 'vpn-exit-1' }))).toBe('ok');
  });

  test('a profile made at home is refused an egress while its storage lasts', async () => {
    const root = tmp();
    store(root, 'scraper');
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'scraper', egress: null }))).toBe('ok');
    let msg = '';
    try { await checkEgressBinding({ profileDir: root, userId: 'scraper', egress: 'vpn-exit-1' }); } catch (err) { msg = err.message; }
    expect(msg).toMatch(/scraper.*this host's own address.*vpn-exit-1/s);
    expect(msg).toContain(userDir(root, 'scraper'));
    expect(fs.existsSync(path.join(userDir(root, 'scraper'), 'egress.json'))).toBe(false);
  });

  test('a profile made through an egress is refused another, or none, until its storage is deleted', async () => {
    const root = tmp();
    await checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: 'vpn-exit-1' });
    store(root, 'egress-a');
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: 'vpn-exit-2' }))).toBe('409 egress_changed');
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: null }))).toBe('409 egress_changed');
    fs.rmSync(userDir(root, 'egress-a'), { recursive: true });
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'egress-a', egress: 'vpn-exit-2' }))).toBe('ok');
  });

  test('an unmapped profile with no storage is left alone: nothing is written', async () => {
    const root = tmp();
    expect(await code(checkEgressBinding({ profileDir: root, userId: 'agent-profile', egress: null }))).toBe('ok');
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('an egress is checked before a session uses it', () => {
  const egress = (port, password = 'pw') => ({ name: 'test-egress', server: `http://127.0.0.1:${port}`, host: '127.0.0.1', port, username: 'egress-user', password });
  const listen = (onConn) => new Promise((resolve) => { const s = net.createServer(onConn); s.listen(0, '127.0.0.1', () => resolve(s)); });
  const fails = async (p) => { try { await p; return 'ok'; } catch (err) { return `${err.statusCode} ${err.code} ${err.message}`; } };

  test('a proxy that takes the login passes, and sees a CONNECT to nowhere with that login', async () => {
    let head = '';
    const s = await listen((c) => c.once('data', (d) => { head = String(d); c.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }));
    expect(await fails(probeEgress(egress(s.address().port)))).toBe('ok');
    s.close();
    expect(head).toMatch(/^CONNECT 127\.0\.0\.1:9 HTTP\/1\.1\r\n/);
    expect(head).toContain('Proxy-Authorization: Basic ' + Buffer.from('egress-user:pw').toString('base64'));
  });

  test('a proxy that answers 407 fails the session, without the password in the message', async () => {
    const s = await listen((c) => c.once('data', () => c.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')));
    const out = await fails(probeEgress(egress(s.address().port, 'wrong-pw')));
    s.close();
    expect(out).toMatch(/^503 egress_auth_refused .*test-egress.*407/);
    expect(out).not.toContain('wrong-pw');
  });

  // Gluetun's HTTP proxy answers a wrong login with 401, and 407 only to a request with no login at all (measured through the
  // fence, 2026-11-28): both refuse the session.
  test('a proxy that answers a wrong login with 401 fails the session too', async () => {
    const s = await listen((c) => c.once('data', () => c.end('HTTP/1.1 401 Unauthorized\r\n\r\n')));
    const out = await fails(probeEgress(egress(s.address().port, 'wrong-pw')));
    s.close();
    expect(out).toMatch(/^503 egress_auth_refused .*test-egress.*401/);
  });

  test('a closed port fails the session', async () => {
    const s = await listen(() => {});
    const { port } = s.address();
    await new Promise((r) => s.close(r));
    expect(await fails(probeEgress(egress(port)))).toMatch(/^503 egress_unreachable .*test-egress.*127\.0\.0\.1:\d+/);
  });

  test('a proxy that never answers fails the session at the timeout', async () => {
    const s = await listen(() => {});
    const out = await fails(probeEgress(egress(s.address().port), { timeoutMs: 300 }));
    s.close();
    expect(out).toMatch(/^503 egress_unreachable .*no answer/);
  });
});

describe('the WebRTC guard', () => {
  const fakeBrowser = (candidates) => {
    const calls = { contexts: [], closed: 0 };
    return {
      calls,
      newContext: async (opts) => {
        calls.contexts.push(opts);
        return { newPage: async () => ({ evaluate: async () => candidates }), close: async () => { calls.closed++; } };
      },
    };
  };
  const egress = { name: 'e', server: 'http://127.0.0.1:1', username: 'u', password: 'p' };

  test('passes a browser whose proxied context gathers nothing, once per browser', async () => {
    const b = fakeBrowser([]);
    await verifyWebRtcGuard(b, egress);
    await verifyWebRtcGuard(b, egress);
    expect(b.calls.contexts).toEqual([{ proxy: { server: egress.server, username: 'u', password: 'p' } }]);
    expect(b.calls.closed).toBe(1);
  });

  test('refuses a browser whose proxied context gathers a host candidate, every time', async () => {
    const b = fakeBrowser(['candidate:0 1 UDP 2122252543 x.local 5000 typ host']);
    const one = await fails(verifyWebRtcGuard(b, egress));
    const two = await fails(verifyWebRtcGuard(b, egress));
    expect(one).toMatch(/^503 egress_webrtc_unguarded /);
    expect(two).toBe(one);
    expect(b.calls.closed).toBe(1);
  });

  const fails = async (p) => { try { await p; return 'ok'; } catch (err) { return `${err.statusCode} ${err.code} ${err.message}`; } };
});
