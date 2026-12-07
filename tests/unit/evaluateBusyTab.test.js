import { startServer, stopServer, getServerUrl } from '../helpers/startServer.js';
import { createClient } from '../helpers/client.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a tab with a running evaluate', () => {
  let serverUrl;

  beforeAll(async () => {
    await startServer(0, { MAX_TABS_PER_SESSION: '2', PROMETHEUS_ENABLED: '1' });
    serverUrl = getServerUrl();
  }, 120000);

  afterAll(async () => {
    await stopServer();
  }, 30000);

  function helpers(client) {
    const start = (tabId, expression, timeoutMs) => client.request(
      'POST', `/tabs/${tabId}/evaluate`, { userId: client.userId, expression, async: true, timeoutMs });
    const read = (tabId, jobId, waitMs = 0) => client.request(
      'GET', `/tabs/${tabId}/evaluate/${jobId}?${new URLSearchParams({ userId: client.userId, waitMs: String(waitMs) })}`, null, { timeout: 20000 });
    const cancel = (tabId, jobId) => client.request(
      'DELETE', `/tabs/${tabId}/evaluate/${jobId}?${new URLSearchParams({ userId: client.userId })}`);
    const tabIds = async () => (await client.request('GET', `/tabs?userId=${client.userId}`)).tabs.map((t) => t.tabId ?? t.targetId);
    return { start, read, cancel, tabIds };
  }

  test('closing a busy tab waits for its job, which still completes', async () => {
    const client = createClient(serverUrl);
    const { start, read, tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(r => setTimeout(() => r(5), 2500))', 10000);
      const closing = await client.closeTab(tabId);
      expect(closing).toMatchObject({ ok: true, tabId, closing: 'after_evaluate', evaluating: 1, jobIds: [job.jobId] });
      expect(await tabIds()).toContain(tabId);
      expect(await read(tabId, job.jobId, 10000)).toMatchObject({ state: 'done', result: 5 });
      await wait(300);
      expect(await tabIds()).not.toContain(tabId);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('force closes now and the job reports tab_closed', async () => {
    const client = createClient(serverUrl);
    const { start, read, tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(() => {})', 20000);
      const closed = await client.request('DELETE', `/tabs/${tabId}`, { userId: client.userId, force: true });
      expect(closed.ok).toBe(true);
      expect(closed.closing).toBeUndefined();
      expect(await tabIds()).not.toContain(tabId);
      expect(await read(tabId, job.jobId, 5000)).toMatchObject({ state: 'error', code: 'tab_closed' });
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('a deferred close runs at the deadline of a script that never settles', async () => {
    const client = createClient(serverUrl);
    const { start, read, tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(() => {})', 1500);
      expect((await client.closeTab(tabId)).closing).toBe('after_evaluate');
      expect((await client.closeTab(tabId)).closing).toBe('after_evaluate');
      await wait(2500);
      expect(await tabIds()).not.toContain(tabId);
      expect((await read(tabId, job.jobId)).state).toBe('timeout');
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('closing a tab group defers its busy tabs', async () => {
    const client = createClient(serverUrl);
    const { start, read, tabIds } = helpers(client);
    try {
      const busy = (await client.createTab()).tabId;
      const idle = (await client.createTab()).tabId;
      const job = await start(busy, 'new Promise(r => setTimeout(() => r(1), 2000))', 10000);
      const closed = await client.closeTabGroup();
      expect(closed.deferred).toEqual([busy]);
      const open = await tabIds();
      expect(open).toContain(busy);
      expect(open).not.toContain(idle);
      expect((await read(busy, job.jobId, 10000)).state).toBe('done');
      await wait(300);
      expect(await tabIds()).not.toContain(busy);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('navigation on a busy tab answers 409 tab_busy, and force navigates', async () => {
    const client = createClient(serverUrl);
    const { start } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(() => {})', 20000);
      for (const [route, body] of [['navigate', { url: 'about:blank' }], ['back', {}], ['forward', {}], ['refresh', {}]]) {
        const refused = await client.request('POST', `/tabs/${tabId}/${route}`, { userId: client.userId, ...body }).catch((e) => e);
        expect([route, refused.status, refused.data?.code, refused.data?.retryable, refused.data?.jobIds]).toEqual([route, 409, 'tab_busy', true, [job.jobId]]);
      }
      const forced = await client.request('POST', `/tabs/${tabId}/refresh`, { userId: client.userId, force: true });
      expect(forced.ok).toBe(true);
    } finally {
      await client.request('DELETE', `/tabs/group/${client.sessionKey}`, { userId: client.userId, force: true }).catch(() => {});
      await client.cleanup();
    }
  }, 30000);

  test('a sync evaluate is counted as evaluating, with no job ids to cancel', async () => {
    const client = createClient(serverUrl);
    const { tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const sync = client.request('POST', `/tabs/${tabId}/evaluate`, { userId: client.userId, expression: 'new Promise(r => setTimeout(() => r(3), 2000))', timeoutMs: 10000 }, { timeout: 20000 });
      await wait(300);
      const refused = await client.request('POST', `/tabs/${tabId}/refresh`, { userId: client.userId }).catch((e) => e);
      expect(refused.status).toBe(409);
      expect(refused.data.evaluating).toBe(1);
      expect(refused.data).not.toHaveProperty('jobIds');
      const closing = await client.closeTab(tabId);
      expect(closing).toMatchObject({ closing: 'after_evaluate', evaluating: 1 });
      expect(closing).not.toHaveProperty('jobIds');
      expect((await sync).result).toBe(3);
      await wait(300);
      expect(await tabIds()).not.toContain(tabId);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('pressure cleanup spares a busy tab', async () => {
    const client = createClient(serverUrl);
    const { start, tabIds } = helpers(client);
    try {
      const busy = (await client.createTab()).tabId;
      const idle = (await client.createTab()).tabId;
      await start(busy, 'new Promise(() => {})', 20000);
      const options = { dryRun: false, minIdleMs: 0, minTabsPerSession: 0, maxTabsToClose: 50, closeEmptySessions: false };
      await client.request('POST', '/pressure/cleanup', options);
      const result = await client.request('POST', '/pressure/cleanup', options);
      expect(result.preserved.evaluating).toBeGreaterThanOrEqual(1);
      const open = await tabIds();
      expect(open).toContain(busy);
      expect(open).not.toContain(idle);
    } finally {
      await client.request('DELETE', `/tabs/group/${client.sessionKey}`, { userId: client.userId, force: true }).catch(() => {});
      await client.cleanup();
    }
  }, 30000);

  test('a new tab past the limit recycles an idle tab, not the busy one', async () => {
    const client = createClient(serverUrl);
    const { start, tabIds } = helpers(client);
    try {
      const busy = (await client.createTab()).tabId;
      const used = (await client.createTab()).tabId;
      for (let i = 0; i < 3; i++) await client.evaluate(used, '1');
      await start(busy, 'new Promise(() => {})', 20000);
      const third = (await client.createTab()).tabId;
      const open = await tabIds();
      expect(open).toContain(busy);
      expect(open).toContain(third);
      expect(open).not.toContain(used);
    } finally {
      await client.request('DELETE', `/tabs/group/${client.sessionKey}`, { userId: client.userId, force: true }).catch(() => {});
      await client.cleanup();
    }
  }, 30000);

  test('cancelling a job marks it cancelled and lets a deferred close run', async () => {
    const client = createClient(serverUrl);
    const { start, read, cancel, tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(() => {})', 20000);
      expect((await client.closeTab(tabId)).closing).toBe('after_evaluate');
      expect(await cancel(tabId, job.jobId)).toMatchObject({ jobId: job.jobId, state: 'cancelled' });
      await wait(300);
      expect(await tabIds()).not.toContain(tabId);
      expect((await read(tabId, job.jobId)).state).toBe('cancelled');

      const other = (await client.createTab()).tabId;
      const quick = await start(other, '7', 5000);
      expect((await read(other, quick.jobId, 5000)).state).toBe('done');
      expect(await cancel(other, quick.jobId)).toMatchObject({ state: 'done', result: 7 });
      const stranger = await client.request('DELETE', `/tabs/${other}/evaluate/${quick.jobId}?userId=someone-else`).catch((e) => e);
      expect(stranger.status).toBe(404);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('a script that throws on a tab whose close waits is an error, not tab_closed', async () => {
    const client = createClient(serverUrl);
    const { start, read, tabIds } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise((_, reject) => setTimeout(() => reject(new Error("boom")), 1500))', 10000);
      expect((await client.closeTab(tabId)).closing).toBe('after_evaluate');
      const failed = await read(tabId, job.jobId, 10000);
      expect(failed.state).toBe('error');
      expect(failed.code).toBeUndefined();
      expect(failed.error).toMatch(/boom/);
      await wait(300);
      expect(await tabIds()).not.toContain(tabId);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('every state a job reports is in the published EvaluateJob schema', async () => {
    const client = createClient(serverUrl);
    const { start, read, cancel } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const job = await start(tabId, 'new Promise(() => {})', 20000);
      await cancel(tabId, job.jobId);
      const spec = await client.request('GET', '/openapi.json');
      expect(spec.components.schemas.EvaluateJob.properties.state.enum).toContain((await read(tabId, job.jobId)).state);
    } finally {
      await client.cleanup();
    }
  }, 30000);

  test('a deferred close outlived by its session leaves the session that replaced it alone', async () => {
    const client = createClient(serverUrl);
    const scaled = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 };
    const derived = `${client.userId}~800x600@2`;
    const derivedTabs = async () => (await client.request('GET', `/tabs?userId=${encodeURIComponent(derived)}`)).tabs.map((t) => t.tabId ?? t.targetId);
    try {
      const first = await client.request('POST', '/tabs', { userId: client.userId, sessionKey: client.sessionKey, ...scaled });
      await client.request('POST', `/tabs/${first.tabId}/evaluate`, { userId: derived, expression: 'new Promise(() => {})', async: true, timeoutMs: 2000 });
      const closing = await client.request('DELETE', `/tabs/${first.tabId}?${new URLSearchParams({ userId: derived })}`);
      expect(closing.closing).toBe('after_evaluate');
      await client.request('DELETE', `/sessions/${encodeURIComponent(derived)}`);
      const second = await client.request('POST', '/tabs', { userId: client.userId, sessionKey: client.sessionKey, ...scaled });
      await wait(3000);
      expect(await derivedTabs()).toContain(second.tabId);
    } finally {
      await client.request('DELETE', `/sessions/${encodeURIComponent(derived)}`).catch(() => {});
      await client.cleanup();
    }
  }, 30000);

  test('/metrics counts evaluate jobs by state', async () => {
    const client = createClient(serverUrl);
    const { start, read, cancel } = helpers(client);
    try {
      const { tabId } = await client.createTab();
      const done = await start(tabId, '1', 5000);
      await read(tabId, done.jobId, 5000);
      const stuck = await start(tabId, 'new Promise(() => {})', 20000);
      await cancel(tabId, stuck.jobId);
      const metrics = await client.request('GET', '/metrics');
      expect(metrics).toMatch(/^camofox_evaluate_jobs_total\{state="done"\} [1-9]/m);
      expect(metrics).toMatch(/^camofox_evaluate_jobs_total\{state="cancelled"\} [1-9]/m);
    } finally {
      await client.cleanup();
    }
  }, 30000);
});
