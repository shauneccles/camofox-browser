import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchServer } from '../../lib/launcher.js';
import { loadConfig } from '../../lib/config.js';
import { createClient } from '../helpers/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(port) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) return;
    } catch { /* not ready */ }
    await sleep(500);
  }
  throw new Error(`server on ${port} did not start`);
}

function profileFor(profileDir, userId, state) {
  const userDir = path.join(profileDir, crypto.createHash('sha256').update(userId).digest('hex').slice(0, 32));
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'storage-state.json'), JSON.stringify(state));
}

// One local site per origin (each its own port). /show reports, on its first script, what its localStorage holds;
// every request's raw head (header names in order and as cased, HTTP version) is recorded.
async function site(name, routes = {}) {
  const s = { name, seen: [], heads: [] };
  s.server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    s.heads.push({ path: url.pathname + url.search, method: req.method, httpVersion: req.httpVersion, rawHeaders: req.rawHeaders });
    if (url.pathname === '/seen') {
      s.seen.push(url.searchParams.get('v'));
      res.writeHead(204);
      return res.end();
    }
    const route = routes[url.pathname];
    if (route) return route(url, res);
    res.writeHead(200, { 'content-type': 'text/html' });
    if (url.pathname === '/show') {
      return res.end('<!doctype html><title>show</title><script>new Image().src = "/seen?v=" + encodeURIComponent(String(localStorage.getItem("k")))</script>');
    }
    res.end('<!doctype html><title>' + name + '</title><p>' + name + '</p>');
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.origin = 'http://127.0.0.1:' + s.server.address().port;
  return s;
}

const html = (res, body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>hub</title>' + body); };

// While a profile's localStorage is restored in the background, a page must not reach an origin before that origin's
// saved entries are back: not through camofox's own navigation, a script, a click, a popup or an iframe. Many filler
// origins come first in the saved state, so every target is still pending when a page reaches it. An HTTP redirect
// cannot be held without the page being able to tell (the next test): the page that lands keeps its origin, which the
// background then never writes (dropped-for-live).
describe('background storage restore', () => {
  test('every way a page reaches a pending origin sees its restored localStorage on first load', async () => {
    const hub = await site('hub', {
      '/redirect': (url, res) => { res.writeHead(302, { location: url.searchParams.get('to') }); res.end(); },
      '/script': (url, res) => html(res, '<script>location.href = ' + JSON.stringify(url.searchParams.get('to')) + '</script>'),
      '/link': (url, res) => html(res, '<a id="go" href="' + url.searchParams.get('to') + '">go</a>'),
      '/popup': (url, res) => html(res, '<button id="go" onclick="window.open(' + JSON.stringify(url.searchParams.get('to')).replace(/"/g, '&quot;') + ')">go</button>'),
      '/frame': (url, res) => html(res, '<iframe src="' + url.searchParams.get('to') + '"></iframe>'),
    });
    const targets = {};
    // The redirect's page writes a key of its own and listens for storage events on its first script.
    const live = { '/live': (url, res) => html(res, '<!doctype html><title>live</title><script>window.__ev = []; addEventListener("storage", (e) => __ev.push(String(e.key))); var before = localStorage.getItem("k"); localStorage.setItem("live", "1"); new Image().src = "/seen?v=" + encodeURIComponent(String(before))</script>') };
    for (const name of ['redirect', 'script', 'link', 'popup', 'frame', 'headers']) targets[name] = await site(name, name === 'redirect' ? live : {});
    const fillers = Array.from({ length: 80 }, (_, i) => ({ origin: `https://filler-${i}.example`, localStorage: [{ name: 'k', value: 'f' + i }] }));
    const saved = Object.fromEntries(Object.entries(targets).map(([name, s]) => [s.origin, 'v-' + name]));
    const cookie = { name: 'sid', value: 'kept', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' };
    const state = {
      cookies: [cookie],
      origins: [
        ...fillers,
        // #15948's restricted port, and an origin uBlock Origin blocks as a document (when its lists have loaded).
        { origin: 'https://example.org:25', localStorage: [{ name: 'k', value: 'restricted' }] },
        { origin: 'https://7.html-load.com', localStorage: [{ name: 'k', value: 'blocked' }] },
        ...Object.entries(saved).map(([origin, value]) => ({ origin, localStorage: [{ name: 'k', value }] })),
      ],
    };
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-bg-restore-'));
    const userId = 'bg-' + crypto.randomUUID();
    const baselineUser = 'base-' + crypto.randomUUID();
    profileFor(profileDir, userId, state);
    // The baseline profile has the same cookie and nothing to restore, so nothing of its is ever held.
    profileFor(profileDir, baselineUser, { cookies: [cookie], origins: [] });

    const lines = [];
    const port = Math.floor(4100 + Math.random() * 800);
    const server = launchServer({
      pluginDir: path.resolve(__dirname, '../..'),
      port,
      env: { ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', CAMOFOX_PROFILE_DIR: profileDir },
      log: { info: (m) => lines.push(m), error: (m) => lines.push(m) },
    });
    const held = (origin) => lines.some((l) => l.includes('held a page until its origin was ready') && l.includes(JSON.stringify(origin)));
    const seen = async (s) => {
      for (let i = 0; i < 100 && !s.seen.length; i++) await sleep(100);
      return s.seen[0];
    };
    try {
      await waitForServer(port);
      const client = createClient(`http://localhost:${port}`);
      client.userId = userId;
      const tab = await client.createTab(hub.origin + '/start', { retries: 0 });
      // Cookies are in place when the first tab is handed back.
      expect((await client.evaluate(tab.tabId, 'document.cookie')).result).toContain('sid=kept');

      // camofox's own navigation, held by the route: the request reaches the server exactly as an unheld one does.
      await client.navigate(tab.tabId, targets.headers.origin + '/hdr?case=held');
      expect(held(targets.headers.origin)).toBe(true);

      // A redirect cannot be held, so its page lands before its origin is restored: that origin is the page's from then on.
      const redirect = await client.createTab(hub.origin + '/redirect?to=' + encodeURIComponent(targets.redirect.origin + '/live'), { retries: 0 });
      expect(await seen(targets.redirect)).toBe('null');
      const script = await client.createTab(hub.origin + '/script?to=' + encodeURIComponent(targets.script.origin + '/show'), { retries: 0 });
      expect(await seen(targets.script)).toBe('v-script');
      const link = await client.createTab(hub.origin + '/link?to=' + encodeURIComponent(targets.link.origin + '/show'), { retries: 0 });
      await client.click(link.tabId, { selector: '#go' });
      expect(await seen(targets.link)).toBe('v-link');
      const popup = await client.createTab(hub.origin + '/popup?to=' + encodeURIComponent(targets.popup.origin + '/show'), { retries: 0 });
      await client.click(popup.tabId, { selector: '#go' });
      expect(await seen(targets.popup)).toBe('v-popup');
      await client.createTab(hub.origin + '/frame?to=' + encodeURIComponent(targets.frame.origin + '/show'), { retries: 0 });
      expect(await seen(targets.frame)).toBe('v-frame');
      for (const name of ['script', 'link', 'popup', 'frame']) expect([name, held(targets[name].origin)]).toEqual([name, true]);
      for (const s of Object.values(targets)) expect([s.name, s.seen.length <= 1]).toEqual([s.name, true]);

      // A checkpoint waits for the restore to finish, then saves every origin that restored, and does not fail on the
      // restricted port (dropped, and taken out of the origins Playwright exports).
      const exported = await client.request('GET', `/sessions/${encodeURIComponent(userId)}/storage_state`);
      expect(exported.cookies.map((c) => `${c.name}=${c.value}`)).toContain('sid=kept');
      const back = Object.fromEntries(exported.origins.map((o) => [o.origin, o.localStorage.find((e) => e.name === 'k')?.value]));
      for (const [origin, value] of Object.entries(saved)) if (origin !== targets.redirect.origin) expect(back[origin]).toBe(value);
      for (const f of fillers) expect(back[f.origin]).toBe(f.localStorage[0].value);
      expect(back['https://example.org:25']).toBeUndefined();
      const done = lines.find((l) => l.includes('storage state restore: background done'));
      expect(done).toContain('https://example.org:25');
      if (!('https://7.html-load.com' in back)) expect(done).toContain('https://7.html-load.com');

      // The redirect's origin was never written by the background: no storage event reached its page, its own key is
      // intact, the saved key never arrived, and the checkpoint saves the page's value. Logged by origin, not values.
      const after = await client.evaluate(redirect.tabId, 'JSON.stringify({ ev: __ev, live: localStorage.getItem("live"), k: localStorage.getItem("k") })');
      expect(JSON.parse(after.result)).toEqual({ ev: [], live: '1', k: null });
      expect(exported.origins.find((o) => o.origin === targets.redirect.origin)?.localStorage).toEqual([{ name: 'live', value: '1' }]);
      expect(lines.some((l) => l.includes('dropped-for-live') && l.includes(JSON.stringify(targets.redirect.origin)))).toBe(true);
      expect(done).toContain(targets.redirect.origin);
      expect(lines.join('\n')).not.toContain('v-redirect');

      // After the restore no route is installed; and a profile with nothing to restore never had one.
      await client.navigate(tab.tabId, targets.headers.origin + '/hdr?case=after');
      const baseline = createClient(`http://localhost:${port}`);
      baseline.userId = baselineUser;
      const baseTab = await baseline.createTab(hub.origin + '/start', { retries: 0 });
      await baseline.navigate(baseTab.tabId, targets.headers.origin + '/hdr?case=baseline');
      const head = (c) => targets.headers.heads.find((h) => h.path === '/hdr?case=' + c);
      const shape = (h) => ({ method: h.method, httpVersion: h.httpVersion, rawHeaders: h.rawHeaders });
      expect(shape(head('held'))).toEqual(shape(head('baseline')));
      expect(shape(head('after'))).toEqual(shape(head('baseline')));
    } finally {
      server.kill('SIGKILL');
      for (const s of [hub, ...Object.values(targets)]) s.server.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }, 240000);
});

// What a page could check to see that it was held or waited for: resource timing and a buffered PerformanceObserver,
// a buffered ReportingObserver (a synchronous XHR, which an earlier version used to hold a redirect, files a
// deprecation report there), CSP violations and the reports a CSP sends to its site (connect-src 'none'), errors, its
// globals and XMLHttpRequest, and how document.readyState moved. Pages of the restoring profile, reached by
// location.href (held) and by an HTTP 302 (not held), against the same pages for a profile with nothing to restore.
const PROBE = '<!doctype html><html><head><script>' +
  'window.__r={rs:[document.readyState],obs:[],ro:[],vio:[],errs:[],ls:localStorage.getItem("k")};' +
  'new PerformanceObserver(l=>l.getEntries().forEach(e=>__r.obs.push(new URL(e.name).pathname))).observe({type:"resource",buffered:true});' +
  'new ReportingObserver(rs=>rs.forEach(x=>__r.ro.push(x.type)),{buffered:true}).observe();' +
  'document.addEventListener("readystatechange",()=>__r.rs.push(document.readyState));' +
  'addEventListener("securitypolicyviolation",e=>__r.vio.push(e.violatedDirective),true);' +
  'addEventListener("error",e=>__r.errs.push(String(e.message)),true);' +
  'addEventListener("load",()=>setTimeout(()=>{' +
  ' const h=s=>{let x=0;for(const c of s)x=(x*31+c.charCodeAt(0))|0;return x};' +
  ' __r.res=performance.getEntriesByType("resource").map(e=>new URL(e.name).pathname).sort();__r.obs.sort();' +
  ' __r.globals=h(Object.getOwnPropertyNames(window).sort().join());' +
  ' __r.xhr=h(Object.getOwnPropertyNames(XMLHttpRequest.prototype).join()+Function.prototype.toString.call(XMLHttpRequest.prototype.open));' +
  ' document.getElementById("out").textContent=JSON.stringify(__r)},1000));' +
  '</script></head><body><pre id="out"></pre><img src="/pixel.gif"></body></html>';

async function probeSite(name, { csp = false } = {}) {
  const s = { name, paths: [], reports: [] };
  s.server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/csp-report') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { s.reports.push(body); res.writeHead(204); res.end(); });
      return;
    }
    s.paths.push(url.pathname);
    if (url.pathname === '/pixel.gif') { res.writeHead(200, { 'content-type': 'image/gif' }); return res.end(); }
    if (url.pathname !== '/probe') { res.writeHead(404); return res.end(); }
    const headers = { 'content-type': 'text/html' };
    if (csp) {
      headers['content-security-policy'] = "connect-src 'none'; report-uri /csp-report; report-to csp";
      headers['reporting-endpoints'] = 'csp="/csp-report"';
    }
    res.writeHead(200, headers);
    res.end(PROBE);
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.origin = 'http://127.0.0.1:' + s.server.address().port;
  return s;
}

describe('background storage restore, as a page sees it', () => {
  test('a page of a restoring profile cannot tell, a strict CSP included', async () => {
    const hub = await site('hub', {
      '/redirect': (url, res) => { res.writeHead(302, { location: url.searchParams.get('to') }); res.end(); },
      '/script': (url, res) => html(res, '<script>location.href = ' + JSON.stringify(url.searchParams.get('to')) + '</script>'),
    });
    const targets = {
      redirect: await probeSite('redirect'),
      script: await probeSite('script'),
      cspRedirect: await probeSite('cspRedirect', { csp: true }),
      cspScript: await probeSite('cspScript', { csp: true }),
    };
    const fillers = Array.from({ length: 80 }, (_, i) => ({ origin: `https://filler-${i}.example`, localStorage: [{ name: 'k', value: 'f' + i }] }));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-bg-identity-'));
    const userId = 'held-' + crypto.randomUUID();
    const baselineUser = 'unheld-' + crypto.randomUUID();
    profileFor(profileDir, userId, {
      cookies: [],
      origins: [...fillers, ...Object.values(targets).map((s) => ({ origin: s.origin, localStorage: [{ name: 'k', value: 'v-' + s.name }] }))],
    });
    profileFor(profileDir, baselineUser, { cookies: [], origins: [] });
    const lines = [];
    const port = Math.floor(4100 + Math.random() * 800);
    const server = launchServer({
      pluginDir: path.resolve(__dirname, '../..'),
      port,
      env: { ...loadConfig().serverEnv, DEBUG_RESPONSES: 'false', CAMOFOX_PROFILE_DIR: profileDir },
      log: { info: (m) => lines.push(m), error: (m) => lines.push(m) },
    });
    const visit = async (client, url) => {
      const tab = await client.createTab(url, { retries: 0 });
      for (let i = 0; i < 100; i++) {
        const out = await client.evaluate(tab.tabId, 'document.getElementById("out") ? document.getElementById("out").textContent : ""')
          .then((r) => r.result, () => '');
        if (out) return JSON.parse(out);
        await sleep(100);
      }
      throw new Error('no probe result from ' + url);
    };
    const redirect = (s) => hub.origin + '/redirect?to=' + encodeURIComponent(s.origin + '/probe');
    const script = (s) => hub.origin + '/script?to=' + encodeURIComponent(s.origin + '/probe');
    const via = { redirect, script, cspRedirect: redirect, cspScript: script };
    try {
      await waitForServer(port);
      const held = createClient(`http://localhost:${port}`);
      held.userId = userId;
      const unheld = createClient(`http://localhost:${port}`);
      unheld.userId = baselineUser;
      const seen = {};
      for (const [name, s] of Object.entries(targets)) seen[name] = { held: await visit(held, via[name](s)) };
      const logged = (s, what) => lines.some((l) => l.includes(what) && l.includes(JSON.stringify(s.origin)));
      for (const name of ['script', 'cspScript']) expect([name, logged(targets[name], 'held a page until its origin was ready')]).toEqual([name, true]);
      for (const name of ['redirect', 'cspRedirect']) expect([name, logged(targets[name], 'dropped-for-live')]).toEqual([name, true]);
      for (const [name, s] of Object.entries(targets)) seen[name].unheld = await visit(unheld, via[name](s));
      for (const [name, { held: h, unheld: u }] of Object.entries(seen)) {
        // Held: restored before the page's first script. A redirect's page lands first, and its origin is never written.
        expect([name, h.ls]).toEqual([name, /redirect/i.test(name) ? null : 'v-' + name]);
        expect([name, u.ls]).toEqual([name, null]);
        for (const key of ['res', 'obs', 'ro', 'vio', 'errs', 'rs', 'globals', 'xhr']) expect([name, key, h[key]]).toEqual([name, key, u[key]]);
        expect([name, h.ro, h.vio]).toEqual([name, [], []]);
      }
      // Nothing but the page and its image (and the browser's own favicon fetch) ever reached a target, and no CSP sent
      // its site a report.
      for (const s of Object.values(targets)) {
        expect([s.name, [...new Set(s.paths)].filter((p) => p !== '/favicon.ico').sort()]).toEqual([s.name, ['/pixel.gif', '/probe']]);
        expect([s.name, s.reports]).toEqual([s.name, []]);
      }
    } finally {
      server.kill('SIGKILL');
      for (const s of [hub, ...Object.values(targets)]) s.server.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }, 240000);
});
