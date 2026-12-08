// Per-profile permissions (homelab change 0048): a profile (userId) can be granted browser permissions for named
// origins, so a page there does not wait on a permission prompt nobody will answer. Firefox 158 holds a request from a
// public site to this host or the local network (a WebSocket or fetch to 127.0.0.1) on a `loopback-network` or
// `local-network` prompt; `local-network-access` grants both, for that origin and that profile only.
//
//   CAMOFOX_PROFILE_PERMISSIONS  {"<userId>": {"<origin>": ["local-network-access", ...]}}
//
// Each grant is Playwright's context.grantPermissions(permissions, { origin }), made when the profile's context is.
// On Firefox, Juggler sets every other permission it manages to deny for that origin in that context (geolocation and
// notifications answer "denied" there, not "prompt"). Juggler matches a page to a granted origin by URL prefix.

export const GRANTABLE_PERMISSIONS = Object.freeze([
  'geolocation', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock', 'local-network-access',
]);

class PermissionsConfigError extends Error {
  constructor(message) {
    super('profile permissions config: ' + message);
    this.name = 'PermissionsConfigError';
  }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// An origin is written exactly as the browser reports it (scheme, host and any port, no path): a wildcard or a path
// would grant more than the one site named.
function parseOrigin(userId, origin) {
  let url;
  try { url = new URL(origin); } catch { throw new PermissionsConfigError(`profile "${userId}": "${origin}" is not an origin`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new PermissionsConfigError(`profile "${userId}": "${origin}" is not an http(s) origin`);
  }
  if (url.hostname.includes('*')) throw new PermissionsConfigError(`profile "${userId}": "${origin}" is not an origin; name each host, no wildcard`);
  if (url.origin !== origin) {
    throw new PermissionsConfigError(`profile "${userId}": "${origin}" is not an origin; write it as "${url.origin}"`);
  }
  return url.origin;
}

function parsePermissions(userId, origin, permissions) {
  if (!Array.isArray(permissions) || permissions.length === 0) {
    throw new PermissionsConfigError(`profile "${userId}", ${origin}: give a non-empty list of permissions`);
  }
  for (const p of permissions) {
    if (!GRANTABLE_PERMISSIONS.includes(p)) {
      throw new PermissionsConfigError(`profile "${userId}", ${origin}: "${p}" is not one of ${GRANTABLE_PERMISSIONS.join(', ')}`);
    }
  }
  return [...new Set(permissions)];
}

// Throws on a config that does not parse, so a server never starts granting something other than what was written;
// null when no profile is granted anything.
export function parseProfilePermissions(env) {
  if (!env.CAMOFOX_PROFILE_PERMISSIONS) return null;
  let mapping;
  try {
    mapping = JSON.parse(env.CAMOFOX_PROFILE_PERMISSIONS);
  } catch (err) {
    throw new PermissionsConfigError(`CAMOFOX_PROFILE_PERMISSIONS is not JSON (${err.message})`);
  }
  if (!isObject(mapping)) throw new PermissionsConfigError('CAMOFOX_PROFILE_PERMISSIONS is not a JSON object');
  const profiles = new Map();
  for (const [userId, origins] of Object.entries(mapping)) {
    if (!userId.trim()) throw new PermissionsConfigError('a profile name is empty');
    if (!isObject(origins) || Object.keys(origins).length === 0) {
      throw new PermissionsConfigError(`profile "${userId}": give an object of origins, each with its permissions`);
    }
    profiles.set(userId, Object.entries(origins).map(([origin, permissions]) => {
      const o = parseOrigin(userId, origin);
      return { origin: o, permissions: parsePermissions(userId, o, permissions) };
    }));
  }
  return profiles.size ? { profiles } : null;
}

// A derived session (a scaled tab: "<userId>~WxH@S") has its base profile's grants.
export function permissionsForSession(cfg, key, { derived }) {
  if (!cfg) return [];
  const userId = derived ? key.slice(0, key.lastIndexOf('~')) : key;
  return cfg.profiles.get(userId) || [];
}

export async function grantProfilePermissions(context, grants) {
  for (const { origin, permissions } of grants) await context.grantPermissions(permissions, { origin });
}
