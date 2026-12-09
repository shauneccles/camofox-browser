// Which Juggler calls the browser has not answered, and since when: logged before the browser is restarted for not
// opening a page, so a wedge says which call it is stuck on. Only each call's method and timing are kept, never its
// params or result, which carry cookies, storage and page content.

import { jugglerTransport } from './viewport-transport-shim.js';

const MAX_LISTED = 20;

/**
 * Watches the browser's Juggler transport. Returns null when the transport cannot be reached.
 * @returns {{ waiting: (options?: { olderThanMs?: number, now?: number }) => { method: string, ageMs: number, page: boolean }[] } | null}
 */
export function watchProtocol(browser, log = () => {}) {
  try {
    const { transport, unexpected, fields } = jugglerTransport(browser);
    if (!transport) {
      log('warn', `protocol watch: ${unexpected} shape unexpected; not watching`, fields);
      return null;
    }
    if (typeof transport.onmessage !== 'function') {
      log('warn', 'protocol watch: the transport has no message handler yet; not watching', {});
      return null;
    }
    return watchTransport(transport);
  } catch (err) {
    log('warn', 'protocol watch: failed to install', { error: err && err.message });
    return null;
  }
}

// Wraps transport.send and transport.onmessage once; a response (a message with the id of a call) ends the call.
export function watchTransport(transport, clock = Date.now) {
  if (transport.__protocolWatch) return transport.__protocolWatch;
  const pending = new Map();
  const send = transport.send.bind(transport);
  transport.send = (message) => {
    if (message && message.id !== undefined) pending.set(message.id, { method: String(message.method), at: clock(), page: !!message.sessionId });
    return send(message);
  };
  const onmessage = transport.onmessage;
  transport.onmessage = (message) => {
    if (message && message.id !== undefined) pending.delete(message.id);
    return onmessage.call(transport, message);
  };
  const watch = {
    waiting({ olderThanMs = 0, now = clock() } = {}) {
      return [...pending.values()]
        .filter((call) => now - call.at >= olderThanMs)
        .sort((a, b) => a.at - b.at)
        .slice(0, MAX_LISTED)
        .map((call) => ({ method: call.method, ageMs: now - call.at, page: call.page }));
    },
  };
  transport.__protocolWatch = watch;
  return watch;
}
