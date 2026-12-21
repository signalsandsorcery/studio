/**
 * Dual-target midi-generation spec (Web Studio + Electron).
 * Verifies AI gateway endpoints return clean structured no_token envelopes when signed out.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('midi-generation: signed-out gateway calls return clean auth envelopes @web', async ({ page }) => {
  await bootstrapWorkstation(page);

  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        gateway: {
          chatCompletion: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
          embedText: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
          generateLyria: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
        };
      };
    }).electronAPI;

    const chat = await api.gateway.chatCompletion({
      messages: [{ role: 'user', content: 'Generate a 4-bar minor chord progression' }],
    });
    const embed = await api.gateway.embedText({ text: 'warm analog bassline' });
    const lyria = await api.gateway.generateLyria({ prompt: 'ambient pad texture' });
    return { chat, embed, lyria };
  });

  for (const env of [res.chat, res.embed, res.lyria]) {
    expect(env?.success).toBe(false);
    expect(env?.errorCategory).toBe('no_token');
    expect((env?.error || '').toLowerCase()).toContain('sign in');
  }
});
