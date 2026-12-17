import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { createPluginEvents } from '../../lib/plugins.js';

// Mock the launcher module -- index.js no longer imports child_process directly
const mockWatcher = () => {
  const proc = new EventEmitter();
  proc.pid = 12345;
  proc.exitCode = null;
  proc.killed = false;
  proc.getVncStatus = jest.fn(() => ({ running: true, display: ':0', pid: 23456 }));
  proc.kill = jest.fn(() => { proc.killed = true; });
  return proc;
};
const mockStartWatcher = jest.fn(mockWatcher);
const mockResolveVncConfig = jest.fn((pluginConfig = {}) => ({
  enabled: pluginConfig.enabled || false,
  resolution: pluginConfig.resolution
    ? (pluginConfig.resolution.split('x').length > 2 ? pluginConfig.resolution : `${pluginConfig.resolution}x24`)
    : '1920x1080x24',
  vncPassword: pluginConfig.password || '',
  viewOnly: pluginConfig.viewOnly || false,
  vncPort: pluginConfig.vncPort || '5900',
  novncPort: pluginConfig.novncPort || '6080',
}));

jest.unstable_mockModule('./vnc-launcher.js', () => ({
  resolveVncConfig: mockResolveVncConfig,
  startWatcher: mockStartWatcher,
}));

const mockRemoveXvfbDisplayFiles = jest.fn();
jest.unstable_mockModule('../../lib/tmp-cleanup.js', () => ({
  removeXvfbDisplayFiles: mockRemoveXvfbDisplayFiles,
}));

// Mock auth middleware
jest.unstable_mockModule('../../lib/auth.js', () => ({
  requireAuth: () => (_req, _res, next) => next(),
}));

// Minimal VirtualDisplay mock (real class has side-effects that break in test)
class MockVirtualDisplay {
  constructor() {
    this.proc = null;
    this._display = 99;
  }

  get xvfbArgs() {
    return ['-screen', '0', '1x1x24', '-ac', '-nolisten', 'tcp'];
  }

  kill() {
    if (this.proc && !this.proc.killed) this.proc.kill();
  }
}

const { register, languageConfig } = await import('./index.js');

describe('vnc plugin', () => {
  let events, ctx, mockApp, routes;

  beforeEach(() => {
    events = createPluginEvents();
    routes = {};
    mockApp = {
      get: jest.fn((path, ...handlers) => { routes[`GET ${path}`] = handlers; }),
      post: jest.fn((path, ...handlers) => { routes[`POST ${path}`] = handlers; }),
    };
    const displayProvider = { create: () => new MockVirtualDisplay() };
    ctx = {
      events,
      config: {},
      log: jest.fn(),
      sessions: new Map(),
      safeError: (err) => typeof err === 'string' ? err : (err?.message || 'Internal error'),
      VirtualDisplay: MockVirtualDisplay,
      plugin: {
        registerVirtualDisplayProvider: (factory) => { displayProvider.create = factory; },
      },
    };
    ctx.createVirtualDisplay = () => displayProvider.create();
    mockStartWatcher.mockClear();
    mockStartWatcher.mockImplementation(mockWatcher);
    mockResolveVncConfig.mockClear();
    mockRemoveXvfbDisplayFiles.mockClear();
    mockResolveVncConfig.mockImplementation((pluginConfig = {}) => ({
      enabled: pluginConfig.enabled || false,
      resolution: pluginConfig.resolution
        ? (pluginConfig.resolution.split('x').length > 2 ? pluginConfig.resolution : `${pluginConfig.resolution}x24`)
        : '1920x1080x24',
      vncPassword: pluginConfig.password || '',
      viewOnly: pluginConfig.viewOnly || false,
      vncPort: pluginConfig.vncPort || '5900',
      novncPort: pluginConfig.novncPort || '6080',
    }));
  });

  test('does not register when disabled', async () => {
    await register(mockApp, ctx, {});
    expect(mockStartWatcher).not.toHaveBeenCalled();
    expect(mockApp.get).not.toHaveBeenCalled();
  });

  test('registers when pluginConfig.enabled is true', async () => {
    await register(mockApp, ctx, { enabled: true });
    expect(mockStartWatcher).toHaveBeenCalled();
    expect(mockApp.get).toHaveBeenCalledWith(
      '/sessions/:userId/storage_state',
      expect.any(Function),
      expect.any(Function),
    );
    expect(mockApp.post).toHaveBeenCalledWith(
      '/sessions/:userId/front',
      expect.any(Function),
      expect.any(Function),
    );
  });

  test('status endpoint reports watcher state and configured ports without auth', async () => {
    await register(mockApp, ctx, { enabled: true, vncPort: 5901, novncPort: 6081 });

    const handlers = routes['GET /vnc/status'];
    expect(handlers).toHaveLength(1);
    const res = { json: jest.fn() };
    handlers[0]({}, res);

    expect(res.json).toHaveBeenCalledWith({
      enabled: true,
      running: true,
      watcherRunning: true,
      display: ':0',
      vncPort: 5901,
      novncPort: 6081,
      path: '/vnc.html',
    });
  });

  test('status endpoint reports a stopped watcher', async () => {
    await register(mockApp, ctx, { enabled: true });
    const proc = mockStartWatcher.mock.results[0].value;
    proc.exitCode = 1;
    proc.getVncStatus.mockReturnValue({ running: false });

    const res = { json: jest.fn() };
    routes['GET /vnc/status'][0]({}, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ running: false }));
  });

  test('passes resolved config to startWatcher', async () => {
    await register(mockApp, ctx, { enabled: true, password: 'secret', vncPort: 5901 });
    expect(mockStartWatcher).toHaveBeenCalledWith(
      expect.objectContaining({
        vncPassword: 'secret',
        vncPort: 5901,
        log: ctx.log,
        events,
      }),
    );
  });

  test('overrides createVirtualDisplay with custom resolution', async () => {
    await register(mockApp, ctx, { enabled: true, resolution: '1280x720' });

    const vd = ctx.createVirtualDisplay();
    const args = vd.xvfbArgs;
    const screenIdx = args.indexOf('0');
    expect(args[screenIdx + 1]).toBe('1280x720x24');
  });

  test('appends x24 depth to WxH resolution', async () => {
    await register(mockApp, ctx, { enabled: true, resolution: '1920x1080' });

    const vd = ctx.createVirtualDisplay();
    const args = vd.xvfbArgs;
    const screenIdx = args.indexOf('0');
    expect(args[screenIdx + 1]).toBe('1920x1080x24');
  });

  test('preserves explicit depth in resolution', async () => {
    await register(mockApp, ctx, { enabled: true, resolution: '1920x1080x32' });

    const vd = ctx.createVirtualDisplay();
    const args = vd.xvfbArgs;
    const screenIdx = args.indexOf('0');
    expect(args[screenIdx + 1]).toBe('1920x1080x32');
  });

  test("sizes camoufox's real VirtualDisplay, not only the mock", async () => {
    const { VirtualDisplay } = await import('camoufox');
    await register(mockApp, { ...ctx, VirtualDisplay }, { enabled: true, resolution: '1920x1080' });

    const args = ctx.createVirtualDisplay().xvfbArgs;
    expect(args.slice(args.indexOf('-screen'), args.indexOf('-screen') + 3)).toEqual(['-screen', '0', '1920x1080x24']);
  });

  test('names the display first when CAMOFOX_XVFB_MIN_DISPLAY sets one, and leaves it to Xvfb when not', async () => {
    const { VirtualDisplay } = await import('camoufox');
    await register(mockApp, { ...ctx, VirtualDisplay }, { enabled: true, resolution: '1920x1080' });
    const before = process.env.CAMOFOX_XVFB_MIN_DISPLAY;
    try {
      delete process.env.CAMOFOX_XVFB_MIN_DISPLAY;
      expect(ctx.createVirtualDisplay().xvfbArgs[0]).toBe('-screen');
      process.env.CAMOFOX_XVFB_MIN_DISPLAY = '99';
      const args = ctx.createVirtualDisplay().xvfbArgs;
      expect(args[0]).toMatch(/^:\d+$/);
      expect(Number(args[0].slice(1))).toBeGreaterThanOrEqual(99);
      expect(args.slice(args.indexOf('-screen'), args.indexOf('-screen') + 3)).toEqual(['-screen', '0', '1920x1080x24']);
    } finally {
      if (before === undefined) delete process.env.CAMOFOX_XVFB_MIN_DISPLAY;
      else process.env.CAMOFOX_XVFB_MIN_DISPLAY = before;
    }
  });

  test('removes display files only after its Xvfb process exits', async () => {
    await register(mockApp, ctx, { enabled: true });
    const display = ctx.createVirtualDisplay();
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.killed = false;
    proc.kill = jest.fn(() => { proc.killed = true; });
    display.proc = proc;

    display.kill();

    expect(proc.kill).toHaveBeenCalled();
    expect(mockRemoveXvfbDisplayFiles).not.toHaveBeenCalled();
    proc.exitCode = 0;
    proc.emit('exit');
    expect(mockRemoveXvfbDisplayFiles).toHaveBeenCalledWith(99);
  });

  test('storage_state endpoint returns 404 for unknown user', async () => {
    await register(mockApp, ctx, { enabled: true });

    const handler = routes['GET /sessions/:userId/storage_state'].at(-1);
    const req = { params: { userId: 'unknown' }, reqId: 'test' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('storage_state endpoint returns state for active session', async () => {
    await register(mockApp, ctx, { enabled: true });

    const mockState = { cookies: [{ name: 'sid', value: 'abc' }], origins: [] };
    ctx.sessions.set('user-1', {
      context: { storageState: jest.fn(async () => mockState) },
    });

    const handler = routes['GET /sessions/:userId/storage_state'].at(-1);
    const req = { params: { userId: 'user-1' }, reqId: 'test' };
    const res = { json: jest.fn() };

    await handler(req, res);
    expect(ctx.sessions.get('user-1').context.storageState).toHaveBeenCalledWith(undefined);
    expect(res.json).toHaveBeenCalledWith(mockState);
  });

  test('storage_state endpoint includes IndexedDB when persistence opts in', async () => {
    ctx.persistenceStorageStateOptions = { indexedDB: true };
    await register(mockApp, ctx, { enabled: true });

    const storageState = jest.fn(async () => ({ cookies: [], origins: [] }));
    ctx.sessions.set('user-1', { context: { storageState } });

    const handler = routes['GET /sessions/:userId/storage_state'].at(-1);
    await handler(
      { params: { userId: 'user-1' }, reqId: 'test' },
      { json: jest.fn() },
    );

    expect(storageState).toHaveBeenCalledWith({ indexedDB: true });
  });

  test('storage_state endpoint uses safeError on failure', async () => {
    await register(mockApp, ctx, { enabled: true });

    ctx.sessions.set('user-1', {
      context: { storageState: jest.fn(async () => { throw new Error('context destroyed'); }) },
    });

    const handler = routes['GET /sessions/:userId/storage_state'].at(-1);
    const req = { params: { userId: 'user-1' }, reqId: 'test' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(500);
    // safeError returns the message string -- not the raw Error object
    expect(res.json).toHaveBeenCalledWith({ error: 'context destroyed' });
  });

  test('emits vnc:storage:exported and session:storage:export on export', async () => {
    await register(mockApp, ctx, { enabled: true });

    ctx.sessions.set('user-1', {
      context: { storageState: jest.fn(async () => ({ cookies: [], origins: [] })) },
    });

    const exported = [];
    events.on('vnc:storage:exported', (e) => exported.push(e));
    events.on('session:storage:export', (e) => exported.push(e));

    const handler = routes['GET /sessions/:userId/storage_state'].at(-1);
    await handler(
      { params: { userId: 'user-1' }, reqId: 'test' },
      { json: jest.fn() },
    );

    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatchObject({ userId: 'user-1' });
    expect(exported[1]).toMatchObject({
      userId: 'user-1',
      storageState: { cookies: [], origins: [] },
    });
  });

  test('front endpoint returns 404 for unknown user', async () => {
    await register(mockApp, ctx, { enabled: true });

    const handler = routes['POST /sessions/:userId/front'].at(-1);
    const req = { params: { userId: 'unknown' }, reqId: 'test' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('front endpoint raises the newest page for active session', async () => {
    await register(mockApp, ctx, { enabled: true });

    const older = { bringToFront: jest.fn(async () => {}) };
    const newer = { bringToFront: jest.fn(async () => {}) };
    ctx.sessions.set('user-1', { context: { pages: () => [older, newer] } });

    const handler = routes['POST /sessions/:userId/front'].at(-1);
    const req = { params: { userId: 'user-1' }, reqId: 'test' };
    const res = { json: jest.fn() };

    await handler(req, res);
    expect(newer.bringToFront).toHaveBeenCalled();
    expect(older.bringToFront).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  test('front endpoint uses safeError on failure', async () => {
    await register(mockApp, ctx, { enabled: true });

    ctx.sessions.set('user-1', {
      context: { pages: () => [{ bringToFront: jest.fn(async () => { throw new Error('page closed'); }) }] },
    });

    const handler = routes['POST /sessions/:userId/front'].at(-1);
    const req = { params: { userId: 'user-1' }, reqId: 'test' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'page closed' });
  });

  describe('sign-in windows stay on top', () => {
    const order = [];
    const page = (name) => ({ isClosed: () => false, bringToFront: jest.fn(async () => { order.push(name); }) });
    const later = () => Date.now() + 60_000;
    let signIn, agent;

    beforeEach(async () => {
      order.length = 0;
      await register(mockApp, ctx, { enabled: true });
      signIn = { older: page('signin-older'), newest: page('signin') };
      agent = page('agent');
      ctx.sessions.set('prod', { context: { pages: () => [signIn.older, signIn.newest] } });
      ctx.sessions.set('agent', { context: { pages: () => [agent] } });
    });

    test('a keep-alive raises that userId\'s newest window', async () => {
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      expect(order).toEqual(['signin']);
    });

    test('another userId\'s new window is followed by the sign-in window again', async () => {
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1' });
      await events.emitAsync('tab:created', { userId: 'agent~1440x1000@2', tabId: 't2' });
      expect(order).toEqual(['signin', 'signin', 'signin']);
      expect(agent.bringToFront).not.toHaveBeenCalled();
    });

    test('the sign-in profile\'s own new window (a popup, a second tab) is left on top', async () => {
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await events.emitAsync('tab:created', { userId: 'prod', tabId: 'popup' });
      await events.emitAsync('tab:created', { userId: 'prod~1440x1000@2', tabId: 'sized' });
      expect(order).toEqual(['signin']);
    });

    test('several sign-ins are raised in keep-alive order, the latest on top', async () => {
      const other = page('other');
      ctx.sessions.set('sandbox', { context: { pages: () => [other] } });
      await events.emitAsync('session:keepalive', { userId: 'sandbox', until: later() });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1' });
      expect(order).toEqual(['other', 'signin']);
      // A renewed keep-alive moves that sign-in to the top.
      await events.emitAsync('session:keepalive', { userId: 'sandbox', until: later() });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't2' });
      expect(order).toEqual(['signin', 'other']);
    });

    test('an ended or expired keep-alive is no longer raised', async () => {
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await events.emitAsync('session:keepalive:ended', { userId: 'prod' });
      await events.emitAsync('session:keepalive', { userId: 'agent', until: Date.now() - 1 });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'other', tabId: 't1' });
      expect(order).toEqual([]);
    });

    test('a sign-in in a sized session raises that window, not an older one in the base context', async () => {
      const sized = page('signin-sized');
      ctx.sessions.set('prod~1440x1000@2', { context: { pages: () => [sized] } });
      await events.emitAsync('tab:created', { userId: 'prod~1440x1000@2', tabId: 'sized', page: sized });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1', page: agent });
      expect(order).toEqual(['signin-sized', 'signin-sized']);
      // Once that window closes, the profile's newest remaining page is raised.
      await events.emitAsync('tab:destroyed', { userId: 'prod~1440x1000@2', tabId: 'sized' });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't2', page: agent });
      expect(order).toEqual(['signin']);
    });

    test('when a popup closes, the window opened before it is raised, whichever context holds it', async () => {
      const base = page('base-older');
      const sized = page('signin-sized');
      const popup = page('popup');
      ctx.sessions.set('prod', { context: { pages: () => [base] } });
      ctx.sessions.set('prod~1440x1000@2', { context: { pages: () => [sized] } });
      await events.emitAsync('tab:created', { userId: 'prod', tabId: 'base', page: base });
      await events.emitAsync('tab:created', { userId: 'prod~1440x1000@2', tabId: 'sized', page: sized });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await events.emitAsync('tab:created', { userId: 'prod~1440x1000@2', tabId: 'popup', page: popup });
      await events.emitAsync('tab:destroyed', { userId: 'prod~1440x1000@2', tabId: 'popup' });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1', page: agent });
      expect(order).toEqual(['signin-sized']);
      // A page that closed without tab:destroyed gives way the same way.
      sized.isClosed = () => true;
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't2', page: agent });
      expect(order).toEqual(['base-older']);
    });

    test('a sized session alone, with no base context, is still raised', async () => {
      ctx.sessions.delete('prod');
      const sized = page('signin-sized');
      ctx.sessions.set('prod~1440x1000@2', { context: { pages: () => [sized] } });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      expect(order).toEqual(['signin-sized']);
    });

    test('a profile whose keep-alive expired is not a sign-in: its new window is followed by the active one', async () => {
      const bob = page('bob');
      ctx.sessions.set('bob', { context: { pages: () => [bob] } });
      await events.emitAsync('session:keepalive', { userId: 'bob', until: Date.now() + 5 });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      await new Promise((r) => setTimeout(r, 10));
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'bob', tabId: 'b2', page: bob });
      expect(order).toEqual(['signin']);
    });

    test('a sign-in with no window yet, or a raise that fails, does not stop the rest', async () => {
      ctx.sessions.set('broken', { context: { pages: () => [{ isClosed: () => false, bringToFront: jest.fn(async () => { throw new Error('page closed'); }) }] } });
      await events.emitAsync('session:keepalive', { userId: 'not-open-yet', until: later() });
      await events.emitAsync('session:keepalive', { userId: 'broken', until: later() });
      await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
      order.length = 0;
      await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1' });
      expect(order).toEqual(['signin']);
      expect(ctx.log).toHaveBeenCalledWith('warn', 'sign-in window raise failed', expect.objectContaining({ userId: 'broken', error: 'page closed' }));
    });

    describe('a sign-in that names its tab', () => {
      let held, other;
      beforeEach(async () => {
        held = page('held');
        other = page('same-profile-agent');
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'held', page: held });
      });

      test('another agent\'s newer tab in the same profile is followed by the named tab', async () => {
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later(), tabId: 'held' });
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'other', page: other });
        await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1', page: agent });
        expect(order).toEqual(['held', 'held', 'held']);
        expect(other.bringToFront).not.toHaveBeenCalled();
      });

      test('a popup the named tab opens stays on top, and the named tab is raised again once it closes', async () => {
        const popup = page('oauth-popup');
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later(), tabId: 'held' });
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'p1', page: popup, opener: held });
        expect(order).toEqual(['held']);
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'other', page: other });
        expect(order).toEqual(['held', 'oauth-popup']);
        popup.isClosed = () => true;
        await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1', page: agent });
        expect(order).toEqual(['held', 'oauth-popup', 'held']);
      });

      test('a popup from another tab of the profile is not part of the sign-in', async () => {
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'other', page: other });
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later(), tabId: 'held' });
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'p2', page: page('stray-popup'), opener: other });
        expect(order).toEqual(['held', 'held']);
      });

      test('a renewal that names no tab keeps the named one', async () => {
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later(), tabId: 'held' });
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'other', page: other });
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later() });
        expect(order).toEqual(['held', 'held', 'held']);
      });

      test('once the named tab closes, the profile\'s newest window is raised', async () => {
        await events.emitAsync('tab:created', { userId: 'prod', tabId: 'other', page: other });
        await events.emitAsync('session:keepalive', { userId: 'prod', until: later(), tabId: 'held' });
        held.isClosed = () => true;
        order.length = 0;
        await events.emitAsync('tab:created', { userId: 'agent', tabId: 't1', page: agent });
        expect(order).toEqual(['same-profile-agent']);
      });
    });
  });

  test('pins browser window and screen to display resolution on browser:launch-options', async () => {
    await register(mockApp, ctx, { enabled: true, resolution: '1920x1080' });

    const launchConfig = { virtual_display: ':99' };
    await events.emitAsync('browser:launch-options', launchConfig);
    expect(launchConfig.window).toEqual([1920, 1036]);
    expect(launchConfig.config).toMatchObject({
      'screen.availWidth': 1920, 'screen.availHeight': 1036, 'screen.availTop': 0, 'window.screenX': 0, 'window.screenY': 0,
    });
    expect(launchConfig.firefox_user_prefs).toEqual({ 'media.autoplay.default': 5 });
    // Screen must be constrained to the same rectangle: an unpinned screen
    // can be SMALLER than the pinned window, which reads as impossible
    // geometry from inside the page (window > screen, negative offsets).
    expect(launchConfig.screen).toEqual({ minWidth: 1920, maxWidth: 1920, minHeight: 1080, maxHeight: 1080 });
  });

  test('pins navigator languages to the process locale, unless the launch has a locale', async () => {
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    process.env.LC_ALL = 'en_AU.UTF-8';
    try {
      await register(mockApp, ctx, { enabled: true, resolution: '1920x1080' });
      const launchConfig = { virtual_display: ':99' };
      await events.emitAsync('browser:launch-options', launchConfig);
      expect(launchConfig.config).toMatchObject({
        'navigator.language': 'en-AU', 'locale:all': 'en-AU, en',
        'headers.Accept-Language': 'en-AU,en;q=0.5',
      });
      const withLocale = { virtual_display: ':99', locale: 'fr-FR' };
      await events.emitAsync('browser:launch-options', withLocale);
      expect(withLocale.config['navigator.language']).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('languageConfig reads POSIX locales and ignores C', () => {
    expect(languageConfig('de_DE.UTF-8@euro')['headers.Accept-Language']).toBe('de-DE,de;q=0.5');
    expect(languageConfig('en')).toMatchObject({ 'locale:all': 'en', 'headers.Accept-Language': 'en' });
    expect(languageConfig('C.UTF-8')).toBeNull();
    expect(languageConfig(undefined)).toBeNull();
  });

  test('does not pin window when launch has no virtual display', async () => {
    await register(mockApp, ctx, { enabled: true, resolution: '1920x1080' });

    const launchConfig = { virtual_display: undefined };
    await events.emitAsync('browser:launch-options', launchConfig);
    expect(launchConfig.window).toBeUndefined();
  });

  test('watcher is killed on server:shutdown', async () => {
    await register(mockApp, ctx, { enabled: true });

    const proc = mockStartWatcher.mock.results[0].value;
    events.emit('server:shutdown');
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
