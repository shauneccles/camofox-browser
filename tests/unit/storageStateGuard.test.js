import { describe, expect, test } from '@jest/globals';
import { guardStorageState, settleStorageState, StorageStateRefusedError } from '../../lib/storage-state-guard.js';

// A context whose storageState() is still loading its hidden page when close() runs never finishes (Camoufox 158's
// Juggler), as here: a close that does not wait leaves the call pending for good.
function fakeContext() {
  const ctx = { closed: false, calls: 0, finishers: [] };
  ctx.storageState = () => {
    ctx.calls++;
    return new Promise((resolve, reject) => {
      ctx.finishers.push(() => (ctx.closed ? reject(new Error('context closed under storageState')) : resolve({ cookies: [] })));
    });
  };
  ctx.finishAll = () => { for (const f of ctx.finishers.splice(0)) f(); };
  return ctx;
}

describe('storageState guard', () => {
  test('a close waits for the storageState() already running, which then completes', async () => {
    const ctx = guardStorageState(fakeContext());
    const running = ctx.storageState();
    let settled = false;
    const closing = settleStorageState(ctx, 5000).then((ok) => { settled = ok; });
    await Promise.resolve();
    expect(settled).toBe(false); // still waiting on the running call
    ctx.finishAll();
    await closing;
    ctx.closed = true;
    expect(settled).toBe(true);
    await expect(running).resolves.toEqual({ cookies: [] });
  });

  test('once a close has begun, a new storageState() is refused without reaching the context', async () => {
    const ctx = guardStorageState(fakeContext());
    expect(await settleStorageState(ctx, 5000)).toBe(true);
    await expect(ctx.storageState()).rejects.toBeInstanceOf(StorageStateRefusedError);
    expect(ctx.calls).toBe(0);
  });

  test('a call that never settles costs the close no more than the timeout', async () => {
    const ctx = guardStorageState(fakeContext());
    ctx.storageState().catch(() => {});
    const started = Date.now();
    expect(await settleStorageState(ctx, 50)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('a failed storageState() does not hold the close', async () => {
    const ctx = guardStorageState(fakeContext());
    const failing = ctx.storageState();
    ctx.closed = true;
    ctx.finishAll();
    await expect(failing).rejects.toThrow('context closed under storageState');
    expect(await settleStorageState(ctx, 5000)).toBe(true);
  });

  test('guarding twice wraps once, and an unguarded context closes at once', async () => {
    const ctx = fakeContext();
    expect(guardStorageState(guardStorageState(ctx))).toBe(ctx);
    ctx.storageState().catch(() => {});
    expect(ctx.calls).toBe(1);
    expect(await settleStorageState(fakeContext(), 5000)).toBe(true);
  });
});
