import { describe, expect, test } from '@jest/globals';
import { watchProtocol, watchTransport } from '../../lib/protocol-watch.js';

function fakeTransport() {
  const sent = [];
  const received = [];
  const transport = { send: (m) => { sent.push(m); }, onmessage: (m) => { received.push(m); } };
  return { transport, sent, received };
}

describe('protocol watch', () => {
  test('lists the calls with no reply, oldest first, by method and age only', () => {
    let now = 1000;
    const { transport, sent, received } = fakeTransport();
    const watch = watchTransport(transport, () => now);
    transport.send({ id: 1, method: 'Browser.newPage', params: { browserContextId: 'secret-context' } });
    now = 2000;
    transport.send({ id: 2, method: 'Page.evaluate', sessionId: 's1', params: { script: 'document.cookie' } });
    transport.send({ id: 3, method: 'Browser.getCookies', params: {} });
    transport.onmessage({ id: 3, result: { cookies: [{ name: 'auth', value: 'v' }] } });
    transport.onmessage({ method: 'Browser.attachedToTarget', params: {} }); // an event ends no call
    now = 32000;
    expect(watch.waiting()).toEqual([
      { method: 'Browser.newPage', ageMs: 31000, page: false },
      { method: 'Page.evaluate', ageMs: 30000, page: true },
    ]);
    expect(watch.waiting({ olderThanMs: 30500 })).toEqual([{ method: 'Browser.newPage', ageMs: 31000, page: false }]);
    expect(JSON.stringify(watch.waiting())).not.toMatch(/secret|cookie/);
    expect(sent.map((m) => m.id)).toEqual([1, 2, 3]); // every message still reaches the browser
    expect(received).toHaveLength(2); // and every reply and event still reaches Playwright
  });

  test('watching a transport twice wraps it once', () => {
    const { transport, sent } = fakeTransport();
    const first = watchTransport(transport);
    expect(watchTransport(transport)).toBe(first);
    transport.send({ id: 1, method: 'Browser.newPage' });
    expect(sent).toHaveLength(1);
    expect(first.waiting()).toHaveLength(1);
  });

  test('a browser whose transport cannot be reached is not watched, and launch goes on', () => {
    const logs = [];
    expect(watchProtocol({}, (...a) => logs.push(a))).toBeNull();
    expect(logs[0][1]).toBe('protocol watch: client connection shape unexpected; not watching');
  });

  test('reaches the transport the way the viewport shim does', () => {
    const { transport } = fakeTransport();
    const browser = { _connection: { toImpl: () => ({ _connection: { _transport: transport } }) } };
    const watch = watchProtocol(browser);
    transport.send({ id: 7, method: 'Browser.newPage' });
    expect(watch.waiting().map((c) => c.method)).toEqual(['Browser.newPage']);
  });
});
