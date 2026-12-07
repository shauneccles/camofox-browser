// Per-profile egress (patch 0037): a userId mapped to an HTTP proxy that every request of its context goes
// through, for the profile's whole life. The browser is launched with no proxy, so every profile keeps the unit's own
// identity (a launch proxy turns on Camoufox's GeoIP, which replaces the locale and time zone of every profile); the
// egress goes on the mapped profile's context alone. Profiles that are signed in from this host's own address are named
// in CAMOFOX_HOME_IP_USERS and can never be mapped: a sign-in from an anonymous IP is challenged.
//
//   CAMOFOX_EGRESS          {"<egress>": {"server": "http://host:port", "username": "...", "passwordEnv": "VAR"}}
//   CAMOFOX_PROFILE_EGRESS  {"<userId>": "<egress>"}
//   CAMOFOX_HOME_IP_USERS   userIds, comma separated; one ending in * is a prefix
//
// The password is read from the variable passwordEnv names, so it never sits in the mapping.

export class EgressError extends Error {
  constructor(message, { statusCode = 503, code }) {
    super(message);
    this.name = 'EgressError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

class EgressConfigError extends Error {
  constructor(message) {
    super('profile egress config: ' + message);
    this.name = 'EgressConfigError';
  }
}

function json(env, name) {
  try {
    const value = JSON.parse(env[name]);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a JSON object');
    return value;
  } catch (err) {
    throw new EgressConfigError(`${name} is not a JSON object (${err.message})`);
  }
}

function homeIpMatch(patterns, userId) {
  return patterns.find((p) => (p.endsWith('*') ? userId.startsWith(p.slice(0, -1)) : userId === p)) || null;
}

function parseEgress(name, spec, env) {
  if (!spec || typeof spec !== 'object') throw new EgressConfigError(`egress "${name}" is not an object`);
  let url;
  try { url = new URL(String(spec.server)); } catch { throw new EgressConfigError(`egress "${name}": server "${spec.server}" is not a URL`); }
  // An HTTP proxy alone: Juggler answers its 407 with the context's login, and the browser never resolves a proxied
  // host itself. A SOCKS proxy would need neither to hold.
  if (url.protocol !== 'http:') throw new EgressConfigError(`egress "${name}": ${url.protocol.replace(/:$/, '')} is not supported, only an http:// proxy`);
  if (url.username || url.password) throw new EgressConfigError(`egress "${name}": the server URL holds a login; give username and passwordEnv instead`);
  if (!url.port) throw new EgressConfigError(`egress "${name}": server ${url.origin} names no port`);
  if (!spec.username || typeof spec.username !== 'string') throw new EgressConfigError(`egress "${name}": no username`);
  if (!spec.passwordEnv || !env[spec.passwordEnv]) throw new EgressConfigError(`egress "${name}": its password variable ${spec.passwordEnv || '(passwordEnv)'} is empty`);
  return { name, server: `http://${url.host}`, host: url.hostname, port: Number(url.port), username: spec.username, password: env[spec.passwordEnv] };
}

// Throws on any config that could send a profile from the wrong address; null when no profile is mapped.
export function parseProfileEgress(env) {
  if (!env.CAMOFOX_PROFILE_EGRESS) return null;
  const mapping = json(env, 'CAMOFOX_PROFILE_EGRESS');
  if (Object.keys(mapping).length === 0) return null;
  if (env.PROXY_HOST || env.PROXY_PORTS || env.PROXY_BACKCONNECT_HOST) {
    throw new EgressConfigError('PROXY_* is set too: a launch proxy turns on GeoIP, which replaces every profile\'s locale and time zone; launch with no proxy');
  }
  const egresses = env.CAMOFOX_EGRESS ? json(env, 'CAMOFOX_EGRESS') : {};
  const homeIpUsers = (env.CAMOFOX_HOME_IP_USERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const parsed = new Map();
  const profiles = new Map();
  for (const [userId, name] of Object.entries(mapping)) {
    const pattern = homeIpMatch(homeIpUsers, userId);
    if (pattern) {
      throw new EgressConfigError(`profile "${userId}" is bound to this host's own address (CAMOFOX_HOME_IP_USERS: ${pattern}) and can never have an egress`);
    }
    if (!Object.hasOwn(egresses, name)) throw new EgressConfigError(`profile "${userId}" is mapped to egress "${name}", which CAMOFOX_EGRESS does not define`);
    if (!parsed.has(name)) parsed.set(name, parseEgress(name, egresses[name], env));
    profiles.set(userId, parsed.get(name));
  }
  return { profiles, homeIpUsers, passwordEnvs: [...new Set(Object.keys(mapping).map((u) => egresses[mapping[u]].passwordEnv))] };
}

// A derived session (a scaled tab: "<userId>~WxH@S") goes through its base profile's egress.
export function egressForSession(cfg, key, { derived }) {
  if (!cfg) return null;
  const userId = derived ? key.slice(0, key.lastIndexOf('~')) : key;
  return cfg.profiles.get(userId) || null;
}
