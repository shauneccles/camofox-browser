// A context's storageState() opens a hidden page and loads each saved origin in it. A context closed while that page
// was still opening left Camoufox's Juggler waiting for the page for good, and since Juggler opens one page at a time
// for the whole browser, no profile could open a tab until the browser was restarted. So a context's close waits for
// the storageState() calls already running on it, and refuses new ones once the close has begun.

const guards = new WeakMap();

export class StorageStateRefusedError extends Error {
  constructor() {
    super('storageState refused: the context is closing');
    this.code = 'context_closing';
  }
}

// Wraps context.storageState once; returns the context.
export function guardStorageState(context) {
  if (!context || typeof context.storageState !== 'function' || guards.has(context)) return context;
  const state = { running: new Set(), closing: false };
  guards.set(context, state);
  const storageState = context.storageState.bind(context);
  context.storageState = (...args) => {
    if (state.closing) return Promise.reject(new StorageStateRefusedError());
    const call = Promise.resolve(storageState(...args));
    state.running.add(call);
    const done = () => state.running.delete(call);
    call.then(done, done);
    return call;
  };
  return context;
}

// Call before context.close(): refuses new storageState() calls on the context and waits up to timeoutMs for the ones
// running. Resolves true when none is left running, false when the wait ran out.
export async function settleStorageState(context, timeoutMs) {
  const state = guards.get(context);
  if (!state) return true;
  state.closing = true;
  if (state.running.size === 0) return true;
  let timer;
  const settled = Promise.allSettled([...state.running]).then(() => true);
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
  }
}
