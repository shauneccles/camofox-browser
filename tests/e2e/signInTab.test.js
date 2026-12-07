import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

// PUT /sessions/:userId/keepalive with a tabId: only a tab of that profile can be named (the vnc plugin holds it on top).
describe('sign-in keep-alive naming a tab', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    ({ serverUrl, testSiteUrl } = getSharedEnv());
  });

  test('names an open tab of the profile, and refuses another profile\'s tab or a malformed id', async () => {
    const mine = createClient(serverUrl);
    const theirs = createClient(serverUrl);
    try {
      const { tabId } = await mine.createTab(`${testSiteUrl}/pageA`);
      const { tabId: otherTab } = await theirs.createTab(`${testSiteUrl}/pageA`);
      const path = `/sessions/${mine.userId}/keepalive`;

      const ok = await mine.request('PUT', path, { minutes: 1, tabId });
      expect(ok).toMatchObject({ ok: true, userId: mine.userId, tabId });

      await expect(mine.request('PUT', path, { minutes: 1, tabId: otherTab })).rejects.toMatchObject({ status: 404 });
      await expect(mine.request('PUT', path, { minutes: 1, tabId: 'no-such-tab' })).rejects.toMatchObject({ status: 404 });
      await expect(mine.request('PUT', path, { minutes: 1, tabId: 7 })).rejects.toMatchObject({ status: 400 });

      const plain = await mine.request('PUT', path, { minutes: 1 });
      expect(plain).not.toHaveProperty('tabId');
    } finally {
      await mine.request('DELETE', `/sessions/${mine.userId}/keepalive`).catch(() => {});
      await mine.cleanup();
      await theirs.cleanup();
    }
  });
});
