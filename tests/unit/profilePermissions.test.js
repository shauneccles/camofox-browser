import { describe, expect, jest, test } from '@jest/globals';
import { parseProfilePermissions, permissionsForSession, grantProfilePermissions } from '../../lib/profile-permissions.js';

const env = (mapping) => ({ CAMOFOX_PROFILE_PERMISSIONS: typeof mapping === 'string' ? mapping : JSON.stringify(mapping) });
const refused = (e) => { try { parseProfilePermissions(e); } catch (err) { return err.message; } return null; };

describe('the profile permissions config', () => {
  test('is off when nothing is granted', () => {
    expect(parseProfilePermissions({})).toBeNull();
    expect(parseProfilePermissions(env({}))).toBeNull();
  });

  test('maps each profile to its origins and their permissions', () => {
    const cfg = parseProfilePermissions(env({
      'sandbox-runner': { 'https://tenant.example.com': ['local-network-access'], 'http://127.0.0.1:8080': ['notifications', 'notifications'] },
      'agent-profile': { 'https://tenant.example.com': ['local-network-access'] },
    }));
    expect(cfg.profiles.get('sandbox-runner')).toEqual([
      { origin: 'https://tenant.example.com', permissions: ['local-network-access'] },
      { origin: 'http://127.0.0.1:8080', permissions: ['notifications'] },
    ]);
    expect(cfg.profiles.has('another-profile')).toBe(false);
  });

  test.each([
    ['JSON that does not parse', '{sandbox: x}', 'CAMOFOX_PROFILE_PERMISSIONS'],
    ['a list, not an object', [], 'JSON object'],
    ['a profile with no origins', { p: {} }, '"p"'],
    ['an origin with a path', { p: { 'https://tenant.example.com/sites/x': ['local-network-access'] } }, 'write it as "https://tenant.example.com"'],
    ['an origin with a trailing slash', { p: { 'https://tenant.example.com/': ['local-network-access'] } }, 'write it as "https://tenant.example.com"'],
    ['a wildcard', { p: { '*': ['local-network-access'] } }, 'is not an origin'],
    ['a wildcard host', { p: { 'https://*.example.com': ['local-network-access'] } }, 'is not an origin'],
    ['a scheme other than http(s)', { p: { 'ftp://tenant.example.com': ['local-network-access'] } }, 'not an http(s) origin'],
    ['an empty permission list', { p: { 'https://tenant.example.com': [] } }, 'non-empty list'],
    ['a permission Playwright cannot grant on Firefox', { p: { 'https://tenant.example.com': ['loopback-network'] } }, '"loopback-network" is not one of'],
    ['an empty profile name', { ' ': { 'https://tenant.example.com': ['local-network-access'] } }, 'profile name is empty'],
  ])('refuses %s', (_what, mapping, says) => {
    const msg = refused(env(mapping));
    expect(msg).toContain('profile permissions config');
    expect(msg).toContain(says);
  });
});

describe('a session\'s grants', () => {
  const cfg = parseProfilePermissions(env({ 'sandbox-runner': { 'https://tenant.example.com': ['local-network-access'] } }));

  test('are its profile\'s, and a derived (scaled) session has its base profile\'s', () => {
    const grants = [{ origin: 'https://tenant.example.com', permissions: ['local-network-access'] }];
    expect(permissionsForSession(cfg, 'sandbox-runner', { derived: false })).toEqual(grants);
    expect(permissionsForSession(cfg, 'sandbox-runner~1280x720@2', { derived: true })).toEqual(grants);
    expect(permissionsForSession(cfg, 'other-profile', { derived: false })).toEqual([]);
    expect(permissionsForSession(null, 'sandbox-runner', { derived: false })).toEqual([]);
  });

  test('go on the context one origin at a time', async () => {
    const context = { grantPermissions: jest.fn(async () => {}) };
    await grantProfilePermissions(context, [
      { origin: 'https://tenant.example.com', permissions: ['local-network-access'] },
      { origin: 'http://127.0.0.1:8080', permissions: ['notifications'] },
    ]);
    expect(context.grantPermissions.mock.calls).toEqual([
      [['local-network-access'], { origin: 'https://tenant.example.com' }],
      [['notifications'], { origin: 'http://127.0.0.1:8080' }],
    ]);
  });
});
