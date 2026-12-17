import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { launchServer } from '../../lib/launcher.js';
import { loadConfig } from '../../lib/config.js';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const describeLinux = process.platform === 'linux' ? describe : describe.skip;

// A process's state and parent pid, or null once it has gone (a zombie counts as gone).
function procStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return state === 'Z' ? null : { state, ppid: Number(ppid) };
  } catch {
    return null;
  }
}

function xvfbChildren(parentPid) {
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'Xvfb' && procStat(pid)?.ppid === parentPid;
    } catch {
      return false;
    }
  });
}

function screenGeometry(pid) {
  const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  return argv[argv.indexOf('-screen') + 2];
}

// The display Xvfb was given by number (CAMOFOX_XVFB_MIN_DISPLAY), or null when -displayfd chose it.
function displayArg(pid) {
  const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  const named = argv.find((a) => /^:\d+$/.test(a));
  return named ? Number(named.slice(1)) : null;
}

function environKeys(pid) {
  return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((kv) => kv.split('=')[0]).sort();
}

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForServer(port) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) return;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server on ${port} did not start`);
}

// Xvfb starts with PATH and HOME only, not the server's environment (lib/xvfb-env.js), and a server that dies
// any other way than closing the browser (SIGKILL from a test runner, the shutdown watchdog, a crash) takes its
// Xvfb with it: camoufox spawns it through setpriv --pdeathsig. camoufox-js did not, and left it running for good.
describeLinux('Xvfb does not outlive its server', () => {
  // The display number Xvfb takes, at or above CAMOFOX_XVFB_MIN_DISPLAY when it is set, and -displayfd's choice otherwise.
  const cases = [
    ['the default display', {}, '1280x720x24'],
    ['the VNC plugin display', { ENABLE_VNC: '1' }, '1920x1080x24'],
    ['the default display from CAMOFOX_XVFB_MIN_DISPLAY', { CAMOFOX_XVFB_MIN_DISPLAY: '99' }, '1280x720x24'],
    ['the VNC plugin display from CAMOFOX_XVFB_MIN_DISPLAY', { ENABLE_VNC: '1', CAMOFOX_XVFB_MIN_DISPLAY: '99' }, '1920x1080x24'],
  ];

  test.each(cases)('a SIGKILLed server takes %s with it', async (_name, extraEnv, geometry) => {
    const port = Math.floor(4100 + Math.random() * 800);
    const vncEnv = extraEnv.ENABLE_VNC ? { VNC_PORT: String(port + 1000), NOVNC_PORT: String(port + 2000), VNC_BIND: '127.0.0.1' } : {};
    const server = launchServer({
      pluginDir: path.resolve(__dirname, '../..'),
      port,
      env: { ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', ...extraEnv, ...vncEnv },
      log: { info: () => {}, error: () => {} },
    });
    let xvfb = [];
    try {
      await waitForServer(port);
      const client = createClient(`http://localhost:${port}`);
      await client.createTab(`${getSharedEnv().testSiteUrl}/pageA`);
      xvfb = await waitFor(() => { const found = xvfbChildren(server.pid); return found.length ? found : null; }, 10000);
      expect(xvfb).not.toBeNull();
      for (const pid of xvfb) {
        expect(environKeys(pid)).toEqual(['HOME', 'LIBGL_ALWAYS_SOFTWARE', 'PATH', '__GLX_VENDOR_LIBRARY_NAME']);
        // The display has the size camofox asks for, not camoufox's default 1x1x24.
        expect(screenGeometry(pid)).toBe(geometry);
        if (extraEnv.CAMOFOX_XVFB_MIN_DISPLAY) expect(displayArg(pid)).toBeGreaterThanOrEqual(Number(extraEnv.CAMOFOX_XVFB_MIN_DISPLAY));
        else expect(displayArg(pid)).toBeNull();
      }

      server.kill('SIGKILL');
      const gone = await waitFor(() => xvfb.every((pid) => procStat(pid) === null), 5000);
      expect(xvfb.filter((pid) => procStat(pid) !== null)).toEqual([]);
      expect(gone).toBe(true);
    } finally {
      if (server.exitCode === null) server.kill('SIGKILL');
      for (const pid of xvfb || []) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });
});
