// Fail closed (patch 0037): a mapped profile's session is refused when its egress is unreachable or refuses
// the login, so nothing it would load is ever sent from this host's own address; and an egress session is refused in
// a browser whose proxied contexts still gather WebRTC candidates from this host (with
// a downstream Juggler edit, patch-omni.py: a document that did not come through the proxy, an about:blank frame say, gathers nothing).
import net from 'node:net';
import { EgressError } from './profile-egress.js';

// A CONNECT to the proxy's own discard port: an HTTP proxy checks the login first, and with it, fails to connect to
// nothing (502). Nothing leaves the proxy's host either way. A refused login is a 407, or a 401 from Gluetun, which keeps 407
// for a request with no login at all (measured 2026-11-28).
export function probeEgress(egress, { timeoutMs = 5000 } = {}) {
  const where = `${egress.host}:${egress.port}`;
  const unreachable = (why) => new EgressError(`egress "${egress.name}" at ${where} is unreachable (${why}); the session is refused rather than sent from this host`, { code: 'egress_unreachable' });
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: egress.host, port: egress.port });
    let head = '';
    const done = (err) => { clearTimeout(timer); sock.destroy(); if (err) reject(err); else resolve(); };
    const timer = setTimeout(() => done(unreachable(`no answer in ${timeoutMs} ms`)), timeoutMs);
    sock.on('error', (err) => done(unreachable(err.code || err.message)));
    sock.on('connect', () => {
      const login = Buffer.from(`${egress.username}:${egress.password}`).toString('base64');
      sock.write(`CONNECT 127.0.0.1:9 HTTP/1.1\r\nHost: 127.0.0.1:9\r\nProxy-Authorization: Basic ${login}\r\n\r\n`);
    });
    sock.on('data', (d) => {
      head += d;
      const line = head.split('\r\n')[0];
      if (!head.includes('\r\n')) return;
      const status = Number((line.match(/^HTTP\/\d(?:\.\d)? (\d{3})/) || [])[1]);
      if (!status) return done(unreachable(`not an HTTP proxy: ${line.slice(0, 60)}`));
      if (status === 407 || status === 401) return done(new EgressError(`egress "${egress.name}" at ${where} refused the login (${status}); the session is refused rather than sent from this host`, { code: 'egress_auth_refused' }));
      done();
    });
    sock.on('end', () => { if (!head.includes('\r\n')) done(unreachable('closed without an answer')); });
  });
}

// One proxied throwaway context per browser: an about:blank page (a document that did not come through the proxy)
// gathers with no ICE server, so nothing is sent; the guarded browser offers no candidate, an unguarded one its host
// candidate. The verdict is kept for the browser's life.
const verdicts = new WeakMap();
const GATHER = `(async () => {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const found = [];
  pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) found.push(e.candidate.candidate); };
  pc.createDataChannel('guard');
  await pc.setLocalDescription(await pc.createOffer());
  const end = Date.now() + 3000;
  while (pc.iceGatheringState !== 'complete' && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  pc.close();
  return found;
})()`;

export function verifyWebRtcGuard(browser, egress) {
  let verdict = verdicts.get(browser);
  if (!verdict) {
    verdict = (async () => {
      const context = await browser.newContext({ proxy: { server: egress.server, username: egress.username, password: egress.password } });
      try {
        const page = await context.newPage();
        return await page.evaluate(GATHER);
      } finally {
        await context.close().catch(() => {});
      }
    })();
    verdicts.set(browser, verdict);
    verdict.catch(() => verdicts.delete(browser));
  }
  return verdict.then((found) => {
    if (found.length) {
      throw new EgressError(
        `this browser's proxied contexts gather WebRTC candidates from this host (${found.length} in about:blank), so an egress profile's address could leak; its omni.ja lacks the downstream WebRTC edit (patch-omni.py). Egress sessions are refused.`,
        { code: 'egress_webrtc_unguarded' },
      );
    }
  });
}
