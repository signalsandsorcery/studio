/**
 * Web Lab in the real Chrome of an Android device or emulator, over adb:
 *   adb reverse tcp:12865 tcp:12865
 *   ANDROID_SERIAL=emulator-12754 WEB_LAB_URL=http://127.0.0.1:12865/lab/ npx playwright test -c playwright.android.config.ts
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  projects: [
    { name: 'android', testDir: './tests/e2e-android' },
    // The journeys of the Web, with the same steps, in the device's Chrome (tests/e2e-electron/fixtures/web-fixture.ts).
    { name: 'web', testDir: './tests/e2e-web', testMatch: ['android-keyboard.spec.ts', 'inpaint-by-finger.spec.ts', 'phone-journey.spec.ts', 'readable-words.spec.ts', 'song-publish.spec.ts', 'transitions-at-once.spec.ts'] },
  ],
  timeout: 420_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list']],
});
