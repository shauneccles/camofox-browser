/**
 * VNC plugin for camofox-browser.
 *
 * Exposes Camoufox's virtual display via noVNC so a human can interact with
 * the browser visually -- log into sites, solve CAPTCHAs, approve OAuth prompts.
 * After interactive login, export the storage state via the API endpoint this
 * plugin registers.
 *
 * Architecture:
 *   Plugin replaces the default 1x1 Xvfb with a 1920x1080 display (via
 *   ctx.createVirtualDisplay factory override). vnc-watcher.sh detects the
 *   Xvfb process, attaches x11vnc, and noVNC (websockify) proxies it to a
 *   web UI on port 6080.
 *
 * Configuration (camofox.config.json):
 *   {
 *     "plugins": {
 *       "vnc": {
 *         "enabled": true,
 *         "resolution": "1920x1080",
 *         "password": "",
 *         "viewOnly": false,
 *         "vncPort": 5900,
 *         "novncPort": 6080
 *       }
 *     }
 *   }
 *
 * Or via environment variables (override config):
 *   ENABLE_VNC=1           Enable the plugin
 *   VNC_RESOLUTION=1920x1080
 *   VNC_PASSWORD=secret    Optional password for x11vnc
 *   VIEW_ONLY=1            View-only mode (no mouse/keyboard input)
 *   VNC_PORT=5900          x11vnc listen port
 *   NOVNC_PORT=6080        noVNC web UI port
 *
 * Registers:
 *   GET /vnc/status -- report watcher state and configured ports
 *   GET /sessions/:userId/storage_state -- export Playwright storageState as JSON
 *   POST /sessions/:userId/front -- raise the user's newest window on the shared display
 *
 * Sign-in windows stay on top:
 *   Every window is pinned to 0,0 at the display's size and there is no window
 *   manager, so the newest window covers the rest. A person signing in over VNC
 *   lost their window as soon as an agent opened a tab for another userId.
 *   While a userId has a keep-alive from PUT /sessions/:userId/keepalive (a
 *   sign-in in progress), its newest window is raised when the keep-alive
 *   starts and again after any other userId opens a window; with several, the
 *   latest keep-alive ends on top. A keep-alive that names a tabId holds that
 *   tab instead, and popups it opens: it is raised after any other window
 *   opens, the same userId's other tabs included (another agent on the same
 *   profile), and once those pages close the userId's newest window is. The keep-alive's end (DELETE, or its
 *   deadline) releases it. Standing keep-alives (CAMOFOX_KEEPALIVE_USERS) are
 *   not sign-ins and are not raised.
 *
 * Events emitted:
 *   vnc:watcher:started    { pid }
 *   vnc:watcher:stopped    { code, signal }
 *   vnc:storage:exported   { userId, cookies, origins }
 */

import { resolveVncConfig, startWatcher } from './vnc-launcher.js';
import { requireAuth } from '../../lib/auth.js';
import { removeXvfbDisplayFiles } from '../../lib/tmp-cleanup.js';
import { xvfbDisplayArgs, xvfbServerEnv } from '../../lib/xvfb-env.js';

// A desktop keeps a panel, so a maximised window is shorter than the screen and screen.avail* is short of screen.*.
// A window filling the whole screen with avail == screen reads as headless (CreepJS noTaskbar, hasVvpScreenRes).
const PANEL_HEIGHT = 44;

// Camoufox takes navigator.language and Accept-Language from its own fingerprint (en-US) while Intl follows the
// process locale, so with LANG=en_AU.UTF-8 a page saw en-US beside en-AU. This is the process locale for both,
// with stock Firefox's Accept-Language for that list.
export function languageConfig(posixLocale) {
  const tag = String(posixLocale || '').split(/[.@]/)[0].replace('_', '-');
  if (!/^[a-z]{2,3}(-[A-Z]{2})?$/.test(tag)) return null;
  const langs = tag.includes('-') ? [tag, tag.split('-')[0]] : [tag];
  return {
    'navigator.language': tag,
    // navigator.languages follows it (Camoufox 156 dropped its own navigator.languages key); without it Camoufox
    // cuts the list to the first entry.
    'locale:all': langs.join(', '),
    'headers.Accept-Language': langs.length === 2 ? `${langs[0]},${langs[1]};q=0.5` : tag,
  };
}

export async function register(app, ctx, pluginConfig = {}) {
  const { events, config, log, sessions, VirtualDisplay, safeError } = ctx;
  const settings = ctx.plugin?.settings || pluginConfig;

  // Resolve all config (env vars + plugin settings) via the launcher module
  const vncConfig = resolveVncConfig(settings);

  if (!vncConfig.enabled) {
    log('info', 'vnc plugin: disabled (set ENABLE_VNC=1 or plugins.vnc.enabled=true)');
    return;
  }

  // --- Override Xvfb resolution ---
  const { resolution } = vncConfig;

  class VncVirtualDisplay extends VirtualDisplay {
    serverEnv() {
      return xvfbServerEnv();
    }

    // camoufox's VirtualDisplay reads xvfbArgs (camoufox-js read xvfb_args): the VNC display's size, after the display
    // number CAMOFOX_XVFB_MIN_DISPLAY sets (lib/xvfb-env.js).
    get xvfbArgs() {
      const args = super.xvfbArgs;
      const idx = args.indexOf('0');
      if (idx > 0 && args[idx - 1] === '-screen') {
        const patched = [...args];
        patched[idx + 1] = resolution;
        return [...xvfbDisplayArgs(), ...patched];
      }
      return [...xvfbDisplayArgs(), ...args];
    }

    kill() {
      const proc = this.proc;
      if (!proc || this.xvfbDisplayFilesCleanupRegistered) return super.kill();

      this.xvfbDisplayFilesCleanupRegistered = true;
      const cleanup = () => removeXvfbDisplayFiles(this._display);
      if (proc.exitCode === null) proc.once('exit', cleanup);
      else cleanup();
      return super.kill();
    }
  }

  ctx.plugin.registerVirtualDisplayProvider(() => new VncVirtualDisplay());
  log('info', 'vnc plugin: registered Xvfb display provider', { resolution });

  // Pin the browser window to the VNC display. Camoufox otherwise generates a
  // random window size as part of the fingerprint; with no window manager on
  // Xvfb nothing maximises or repositions it, so the window lands smaller and
  // offset from the display VNC clients see (observed 1691x923+229+46 on a
  // 1920x1080 display). launchOptions() consumes `window` while building the
  // config, so the pin happens on the pre-build browser:launch-options hook.
  const [pinWidth, pinHeight] = resolution.split('x').map(Number);
  const language = languageConfig(process.env.LC_ALL || process.env.LANG);
  if (Number.isFinite(pinWidth) && Number.isFinite(pinHeight)) {
    events.on('browser:launch-options', (launchConfig) => {
      // Only pin when the launch actually uses a virtual display (the path
      // this plugin owns); headless fallbacks have no window to pin.
      if (launchConfig.virtual_display === undefined || launchConfig.virtual_display === null) return;
      launchConfig.window = [pinWidth, pinHeight];
      // The window pin alone is not enough: camoufox draws the SCREEN at
      // random, and a screen smaller than the pinned window yields impossible
      // geometry a page can read (window larger than screen, negative
      // screenX/screenY). Constrain the screen to the same rectangle so
      // window <= screen and offsets stay non-negative.
      launchConfig.screen = {
        minWidth: pinWidth,
        maxWidth: pinWidth,
        minHeight: pinHeight,
        maxHeight: pinHeight,
      };
      // Leave a bottom panel's height unused (VNC shows it as a black strip); the window stays at 0,0, so click
      // coordinates are unchanged.
      launchConfig.window = [pinWidth, pinHeight - PANEL_HEIGHT];
      launchConfig.config = {
        ...launchConfig.config,
        'screen.availWidth': pinWidth,
        'screen.availHeight': pinHeight - PANEL_HEIGHT,
        'screen.availLeft': 0,
        'screen.availTop': 0,
        'window.screenX': 0,
        'window.screenY': 0,
        // A locale from CAMOFOX_LOCALE or a proxy's GeoIP is camoufox's to set.
        ...(language && !launchConfig.locale && !launchConfig.geoip ? language : {}),
      };
      // camoufox.cfg allows all autoplay (0). Blocking it (5) roughly halved the media decoder process on video-heavy
      // sites (about 350 to 180 MB); stock Firefox blocks only audible autoplay (1).
      launchConfig.firefox_user_prefs = { ...launchConfig.firefox_user_prefs, 'media.autoplay.default': 5 };
      // camoufox warns on every launch that sets these by hand.
      launchConfig.i_know_what_im_doing = true;
    });
    log('info', 'vnc plugin: pinning browser window to display', { width: pinWidth, height: pinHeight });
  } else {
    log('warn', 'vnc plugin: cannot parse resolution for window pin', { resolution });
  }

  // --- VNC watcher process ---
  log('info', 'vnc plugin enabled', {
    resolution,
    novncPort: vncConfig.novncPort,
    vncPort: vncConfig.vncPort,
    viewOnly: vncConfig.viewOnly,
    passwordProtected: !!vncConfig.vncPassword,
  });

  const watcher = startWatcher({
    resolution: vncConfig.resolution,
    vncPassword: vncConfig.vncPassword,
    viewOnly: vncConfig.viewOnly,
    vncPort: vncConfig.vncPort,
    novncPort: vncConfig.novncPort,
    log,
    events,
  });

  // Clean up watcher on server shutdown
  events.on('server:shutdown', () => {
    if (watcher.exitCode === null) {
      log('info', 'killing vnc watcher on shutdown');
      watcher.kill('SIGTERM');
    }
  });

  // --- HTTP endpoint: GET /vnc/status ---
  app.get('/vnc/status', (_req, res) => {
    const watcherRunning = watcher.exitCode === null && !watcher.killed;
    const vncStatus = watcher.getVncStatus();
    res.json({
      enabled: true,
      running: watcherRunning && vncStatus.running,
      watcherRunning,
      ...(vncStatus.display ? { display: vncStatus.display } : {}),
      vncPort: Number(vncConfig.vncPort),
      novncPort: Number(vncConfig.novncPort),
      path: '/vnc.html',
    });
  });

  // --- HTTP endpoint: GET /sessions/:userId/storage_state ---
  const authMiddleware = requireAuth(config);

  app.get('/sessions/:userId/storage_state', authMiddleware, async (req, res) => {
    try {
      const userId = req.params.userId;
      const session = sessions.get(String(userId));
      if (!session) {
        return res.status(404).json({ error: `No active session for userId="${userId}"` });
      }

      const state = await session.context.storageState(ctx.persistenceStorageStateOptions);

      log('info', 'storage_state exported', {
        reqId: req.reqId,
        userId: String(userId),
        cookies: state.cookies?.length || 0,
        origins: state.origins?.length || 0,
      });

      events.emit('vnc:storage:exported', {
        userId: String(userId),
        cookies: state.cookies?.length || 0,
        origins: state.origins?.length || 0,
      });

      await events.emitAsync('session:storage:export', {
        userId: String(userId),
        storageState: state,
      });

      res.json(state);
    } catch (err) {
      log('error', 'storage_state export failed', { reqId: req.reqId, error: err.message });
      res.status(500).json({ error: safeError(err) });
    }
  });

  // --- Sign-in windows stay on top (see the header) ---
  // A sized session ("<userId>~1440x1000@2") is the same profile as its base userId, in a context of its own.
  const profileOf = (userId) => String(userId).split('~')[0];
  // profile -> { until: keep-alive deadline (ms), held: the named tab's page and the popups it opened, in opening order },
  // in keep-alive order. held is empty for a sign-in that named no tab.
  const signIns = new Map();
  const windows = new Map(); // profile -> [{ tabId, page }] in opening order, across all of its contexts
  const pruneExpired = (now) => {
    for (const [profile, s] of signIns) if (s.until <= now) signIns.delete(profile);
  };
  const newestOpen = (pages) => {
    while (pages.length && pages.at(-1).isClosed?.()) pages.pop();
    return pages.at(-1);
  };
  // The sign-in's window: the newest open page of the tab it named and that tab's popups (an OAuth window, say), else the
  // profile's newest open window, by opening order across its contexts; a closed one gives way to the one before it. Pages
  // the plugin never saw open (none since the server started) fall back to the newest page in its contexts.
  const windowOf = (profile) => {
    const held = newestOpen(signIns.get(profile)?.held || []);
    if (held) return held;
    const opened = windows.get(profile) || [];
    while (opened.length && opened.at(-1).page.isClosed?.()) opened.pop();
    if (opened.length) return opened.at(-1).page;
    for (const [key, session] of sessions) {
      if (key !== profile && !key.startsWith(`${profile}~`)) continue;
      const page = session.context.pages().at(-1);
      if (page) return page;
    }
    return undefined;
  };
  const raiseSignIns = async (reason) => {
    pruneExpired(Date.now());
    for (const profile of signIns.keys()) {
      const page = windowOf(profile);
      if (!page) continue;
      try {
        await page.bringToFront();
      } catch (err) {
        log('warn', 'sign-in window raise failed', { userId: profile, reason, error: err.message });
      }
    }
  };
  events.on('session:keepalive', ({ userId, until, tabId }) => {
    const before = signIns.get(userId);
    signIns.delete(userId);
    // A renewal that names no tab keeps the tab named before.
    const page = tabId ? (windows.get(profileOf(userId)) || []).find((w) => w.tabId === tabId)?.page : undefined;
    signIns.set(userId, { until, held: page ? [page] : tabId ? [] : before?.held || [] });
    return raiseSignIns('keepalive');
  });
  events.on('session:keepalive:ended', ({ userId }) => {
    signIns.delete(userId);
  });
  events.on('tab:created', ({ userId, tabId, page, opener }) => {
    const profile = profileOf(userId);
    if (page) {
      const opened = windows.get(profile) || [];
      opened.push({ tabId, page });
      windows.set(profile, opened);
    }
    // A deadline that passed emits nothing, so an expired sign-in is dropped here before it can count as active.
    pruneExpired(Date.now());
    if (signIns.size === 0) return undefined;
    // A popup of a sign-in's tab is part of the sign-in: it opened on top and stays there.
    const own = signIns.get(profile);
    if (own && opener && page && own.held.includes(opener)) {
      own.held.push(page);
      return undefined;
    }
    // With no tab named, the profile's own new window (a popup, a second tab) is the sign-in's: left on top.
    if (own && own.held.length === 0) return undefined;
    return raiseSignIns('tab_created');
  });
  events.on('tab:destroyed', ({ userId, tabId }) => {
    const profile = profileOf(userId);
    const left = (windows.get(profile) || []).filter((w) => w.tabId !== tabId);
    if (left.length) windows.set(profile, left);
    else windows.delete(profile);
  });

  // --- HTTP endpoint: POST /sessions/:userId/front ---
  app.post('/sessions/:userId/front', authMiddleware, async (req, res) => {
    const userId = String(req.params.userId);
    try {
      const page = sessions.get(userId)?.context.pages().at(-1);
      if (!page) {
        return res.status(404).json({ error: `No browser window for userId="${userId}"` });
      }
      await page.bringToFront();
      res.json({ ok: true });
    } catch (err) {
      log('error', 'bring to front failed', { reqId: req.reqId, userId, error: err.message });
      res.status(500).json({ error: safeError(err) });
    }
  });

  log('info', 'vnc plugin: registered VNC endpoints');
}
