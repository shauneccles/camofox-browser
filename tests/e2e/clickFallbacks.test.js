import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('Click fallbacks', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  test('a click on an element that goes away answers 422 within the budget and keeps the tab', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/click-vanishing`);
      const started = Date.now();
      const err = await client.click(tabId, { selector: '#vanishing' }).then(() => null, (e) => e);
      const elapsed = Date.now() - started;

      expect(err?.status).toBe(422);
      expect(elapsed).toBeLessThan(20000);
      const snapshot = await client.getSnapshot(tabId);
      expect(snapshot.url).toContain('/click-vanishing');
    } finally {
      await client.cleanup();
    }
  }, 60000);
});
