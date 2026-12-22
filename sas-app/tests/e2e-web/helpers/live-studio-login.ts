import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

// Opt in explicitly. The live test writes a disposable project and uses
// the dedicated test account's generation quota. Never run against other hosts.
export async function signIn(page: Page, url: string, checkDialog = false) {
  const origin = 'https://signalsandsorceryapi.com';
  if (new URL(url).origin !== origin) throw new Error('Unexpected Studio origin');
  const {SAS_E2E_EMAIL: email, SAS_E2E_PASSWORD: password} = process.env;
  if (!email || !password) throw new Error('Missing Studio E2E login');
  if (process.env.WEB_STUDIO_LOCAL_BUNDLE === '1') {
    // Chromium loads AudioWorklet scripts outside page routing. Use the
    // matching local worklet for candidate runs only, never for live verification.
    await page.addInitScript(source => {
      if (location.origin !== 'https://signalsandsorceryapi.com' || !location.pathname.startsWith('/studio')) return;
      const original = AudioWorklet.prototype.addModule;
      AudioWorklet.prototype.addModule = async function(url, options) {
        const asset = new URL(String(url), location.href);
        if (asset.origin !== location.origin || asset.pathname !== '/studio/sampler/worklet.js') {
          return original.call(this, url, options);
        }
        const blob = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        try { await original.call(this, blob, options); }
        finally { URL.revokeObjectURL(blob); }
      };
    }, await readFile('dist/browser/sampler/worklet.js', 'utf8'));
    // Exercise the built candidate before publishing it. Only static app
    // files are served locally. Clerk, projects and Gemini use real requests.
    await page.route(url => url.origin === 'https://signalsandsorceryapi.com' &&
      (url.pathname === '/studio' || url.pathname.startsWith('/studio/')), route => {
      const path = new URL(route.request().url()).pathname.slice('/studio/'.length);
      if (path && !/^sampler\/(worklet\.js|grimoire_web_sampler\.wasm|packs\.json)$/.test(path) && !/^assets\/[\w.-]+\.(js|css)$/.test(path)) return route.continue();
      return route.fulfill({path: resolve('dist/browser', path || 'index.html')});
    });
  }
  await page.goto(url, {waitUntil: 'domcontentloaded'});
  const gate = page.getByTestId('signup-gate-modal');
  if (await gate.waitFor({timeout: 6000}).then(() => true).catch(() => false)) {
    await gate.getByRole('button').first().click();
  } else {
    await page.getByRole('button', {name: /sign up \/ sign in/i}).click();
  }
  const field = page.locator('input[name=identifier],input[type=email]').first();
  const secret = page.locator('input[type=password]').first();
  await field.waitFor();
  if (checkDialog) {
    // Clerk derives surface shades from the supplied palette.
    const surface = await page.locator('.cl-card').first().evaluate(card => getComputedStyle(card).backgroundColor);
    expect(surface).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
    expect(Math.max(...surface.match(/\d+/g)!.map(Number))).toBeLessThan(50);
    await expect(page.getByText('Waiting for browser login...')).toHaveCount(0);
  }
  if (new URL(page.url()).origin !== origin) throw new Error('Unexpected sign-in origin');
  await field.fill(email);
  if (!await secret.isVisible()) await field.press('Enter');
  await secret.waitFor();
  if (new URL(page.url()).origin !== origin) throw new Error('Unexpected sign-in origin');
  await secret.fill(password);
  await page.locator('button:visible', {hasText:/^continue$/i}).first().click();
  await page.getByRole('button', {name:'Account menu'}).waitFor({timeout:30000});
  const verified = await page.evaluate(address => {
    const user = (window as unknown as {Clerk:{user:{emailAddresses:Array<{emailAddress:string;verification:{status:string}}>}}}).Clerk.user;
    return user.emailAddresses.some(e => e.emailAddress.toLowerCase() === address.toLowerCase() &&
      e.verification.status === 'verified');
  }, email);
  if (!verified) throw new Error('Expected verified E2E account');
}
