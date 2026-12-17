import fs from 'node:fs';
import path from 'node:path';

// The environment Xvfb is started with. camoufox's VirtualDisplay hands Xvfb the server's whole environment
// (CAMOFOX_ACCESS_KEY among it); Xvfb needs none of it. It gets PATH and HOME, and the Mesa software-GLX settings
// camoufox's own serverEnv() adds. camoufox already ties Xvfb to the server's life (setpriv --pdeathsig TERM).
export function xvfbServerEnv(env = process.env) {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    __GLX_VENDOR_LIBRARY_NAME: 'mesa',
    LIBGL_ALWAYS_SOFTWARE: '1',
  };
}

// How many numbers from CAMOFOX_XVFB_MIN_DISPLAY are tried before giving up.
const DISPLAY_SEARCH_SPAN = 100;

// The display Xvfb is to take, as the argument that names it: [':N'], or [] to leave the choice to Xvfb.
//
// Unset, camoufox's -displayfd lets Xvfb take the first free number from 0. A server in a private /tmp (a systemd
// unit's PrivateTmp= or TemporaryFileSystem=) sees no other X server's lock or socket file, so its Xvfb takes :0, and
// it also listens on the abstract socket @/tmp/.X11-unix/X0, which belongs to the network namespace, not to /tmp.
// libxcb tries that abstract socket before the socket file, so every X client on the host given DISPLAY=:0 reaches
// the browser's Xvfb rather than the desktop, and a window it opens is never seen.
//
// CAMOFOX_XVFB_MIN_DISPLAY=N gives Xvfb the first number from N that no lock file, no socket file and no Unix socket
// in /proc/net/unix (abstract ones included, from any mount namespace) holds. Xvfb given a number with -displayfd
// takes that number and reports it on the descriptor as before.
export function xvfbDisplayArgs(env = process.env, { tmpDir = '/tmp', netUnix = '/proc/net/unix' } = {}) {
  const raw = String(env.CAMOFOX_XVFB_MIN_DISPLAY ?? '').trim();
  if (!raw) return [];
  if (!/^\d{1,5}$/.test(raw)) {
    throw new Error(`CAMOFOX_XVFB_MIN_DISPLAY must be a display number such as 99, got '${raw}'`);
  }
  const min = Number(raw);
  let sockets = '';
  try {
    sockets = fs.readFileSync(netUnix, 'utf8');
  } catch {
    // No /proc/net/unix: lock and socket files still count.
  }
  const held = new Set();
  for (const match of sockets.matchAll(/ @?\/tmp\/\.X11-unix\/X(\d+)$/gm)) held.add(Number(match[1]));
  for (let n = min; n < min + DISPLAY_SEARCH_SPAN; n++) {
    if (held.has(n)) continue;
    if (fs.existsSync(path.join(tmpDir, `.X${n}-lock`))) continue;
    if (fs.existsSync(path.join(tmpDir, '.X11-unix', `X${n}`))) continue;
    return [`:${n}`];
  }
  throw new Error(`no free X display from :${min} to :${min + DISPLAY_SEARCH_SPAN - 1} (CAMOFOX_XVFB_MIN_DISPLAY)`);
}
