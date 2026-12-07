import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('Keyboard-mode typing rhythm', () => {
  let serverUrl;
  let testSiteUrl;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
  });

  test('without a delay, keys are held for varied, human-length times', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/key-holds`);
      const text = 'the quick brown fox';
      await client.type(tabId, { selector: '#input', text, mode: 'keyboard' });
      const value = await client.evaluate(tabId, "document.getElementById('input').value");
      const holds = await client.evaluate(tabId, 'window.holds');
      const typed = value.result ?? value;
      const ms = holds.result ?? holds;

      expect(typed).toBe(text);
      expect(ms).toHaveLength(text.length);
      const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
      expect(mean).toBeGreaterThan(80);
      expect(mean).toBeLessThan(150);
      expect(Math.min(...ms)).toBeGreaterThan(55);
      expect(Math.max(...ms) - Math.min(...ms)).toBeGreaterThan(15);
    } finally {
      await client.cleanup();
    }
  }, 60000);

  test('an explicit delay is kept', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${testSiteUrl}/key-holds`);
      await client.type(tabId, { selector: '#input', text: 'abcdefgh', mode: 'keyboard', delay: 0 });
      const holds = await client.evaluate(tabId, 'window.holds');
      const ms = holds.result ?? holds;

      expect(ms).toHaveLength(8);
      expect(Math.max(...ms)).toBeLessThan(55);
    } finally {
      await client.cleanup();
    }
  }, 60000);
});
