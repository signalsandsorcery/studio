/** A musician with an account, and a model that answers as it was asked. */
import { expect, type Page } from '@playwright/test';
import { modelAnswer } from './pretended-services';

export async function signedIn(page: Page): Promise<void> {
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await page.route(/\/v1\/me$/, (route) => route.fulfill({ json: { id: 'tester', plan: 'free' } }));
  await page.route(/\/v1\/me\/usage$/, (route) =>
    route.fulfill({
      json: {
        tier: 'free',
        tier_display_name: 'Free',
        tokens: { daily_used: 120, daily_limit: 1000, monthly_used: 120, monthly_limit: 10000 },
      },
    }),
  );
}
export async function model(page: Page): Promise<void> {
  let turn = 0;
  await page.route(/\/v1\/gemini\/chat\/completions$/, (route) => route.fulfill({ json: modelAnswer(route.request().postDataJSON() as Parameters<typeof modelAnswer>[0], turn++) }));
}
export async function describeScene(page: Page): Promise<void> {
  await page.getByTestId('contract-description-input').fill('a dark bossa in B flat minor');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('accordion-section-chords')).toContainText('Bb minor', { timeout: 20_000 });
}
