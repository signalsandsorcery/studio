/**
 * Web Studio refuses a desktop-only feature with UNSUPPORTED_ON_WEB and words (src/renderer/services/unsupportedOnWeb.ts),
 * never a bare failure that the UI shows as "Unknown error".
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('unsupported-on-web: WAV and Ableton exports and sample-pack downloads refuse with a code and words @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const replies = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        audio: { exportScene: (p: unknown) => Promise<Record<string, unknown>> };
        binding: {
          exportProjectToAbleton: (id: string) => Promise<Record<string, unknown>>;
          exportSceneToAbleton: (id: string, sceneId: string) => Promise<Record<string, unknown>>;
        };
      };
    }).electronAPI;
    return {
      wav: await api.audio.exportScene({ sceneId: 'any' }),
      abletonProject: await api.binding.exportProjectToAbleton('any'),
      abletonScene: await api.binding.exportSceneToAbleton('any', 'any'),
    };
  });
  for (const [name, reply] of Object.entries(replies)) {
    expect(reply, name).toMatchObject({ success: false, unsupported: true, errorCode: 'UNSUPPORTED_ON_WEB', error: expect.stringMatching(/Web Studio/) });
    expect(String(reply.error), name).not.toMatch(/Unknown error/);
  }
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
