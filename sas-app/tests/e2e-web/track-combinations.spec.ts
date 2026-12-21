import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';
import { getWebSynthPresetById } from '../../src/shared/audio/webSynthPresets';
import type { BrowserPluginTrack } from '../../src/renderer/services/browserPluginState';

const parts = [
  ['instruments', 'instrument', 'Gentle flute melody, enter on beat one'],
  ['drums', 'drum', 'Punchy kick drum on beats one and three'],
  ['synths', 'synth', 'Analog lead, start on the downbeat'],
  ['bass', 'bass', 'Funk bass with low root and upper accents'],
  ['ensemble', 'ensemble', 'Two sustained string voices from beat one'],
  ['arp', 'arp', 'Bright ascending plucks'],
  ['pads', 'pad', 'Warm sustained chord pad'],
] as const;

type Note = { pitch: number; velocity: number; startBeat: number; durationBeats: number };
type Workspace = {
  binding: {newProject: (args: {name: string}) => Promise<{success: boolean; projectId: string}>};
  projectBinding: {getTracks: () => Promise<{tracks: BrowserPluginTrack[]}>};
  pluginHost: {invoke: (id: string, method: string, args: string[], scene: string) => Promise<{notes: Note[]}>};
  trackControl: {setMute: (id: string, muted: boolean) => Promise<{success: boolean}>};
};

// Opt in explicitly. The live test writes a disposable project and uses
// the dedicated test account's generation quota. Never run against other hosts.
async function signIn(page: Page, url: string, checkDialog = false) {
  const origin = 'https://signalsandsorceryapi.com';
  if (new URL(url).origin !== origin) throw new Error('Unexpected Studio origin');
  const {SAS_E2E_EMAIL: email, SAS_E2E_PASSWORD: password} = process.env;
  if (!email || !password) throw new Error('Missing Studio E2E login');
  if (process.env.WEB_STUDIO_LOCAL_BUNDLE === '1') {
    // Exercise the built candidate before publishing it. Only static app
    // files are served locally. Clerk, projects and Gemini use real requests.
    await page.route(url => url.origin === 'https://signalsandsorceryapi.com' &&
      (url.pathname === '/studio' || url.pathname.startsWith('/studio/')), route => {
      const path = new URL(route.request().url()).pathname.slice('/studio/'.length);
      if (path && !/^assets\/[\w.-]+\.(js|css)$/.test(path)) return route.continue();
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

test('new Web project plays every generated MIDI track alone and in all combinations @web', async ({webContext, webLabUrl}) => {
  test.setTimeout(15 * 60_000);
  const page = await webContext.newPage();
  const signedIn = process.env.WEB_STUDIO_LIVE_MIDI === '1';
  if (signedIn) {
    await signIn(page, webLabUrl);
  }
  const calls: number[] = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname.startsWith('/v1/gemini/')) {
      console.log('Gateway generation response', response.status());
      calls.push(response.status());
    }
  });
  const errors = await launchStudio(page, {url: webLabUrl, e2eTestMode: true, dismissModal:false});
  const modal = page.getByTestId('project-binding-modal');
  if (signedIn) await page.getByRole('button', {name:'Account menu'}).waitFor();
  await page.waitForFunction(() => !!window.electronAPI?.binding);
  if (await modal.waitFor({timeout:2000}).then(() => true).catch(() => false)) {
    await modal.getByRole('button', {name:/new project/i}).first().click();
    const input = modal.locator('input[type=text]').first();
    if (await input.waitFor({timeout:2000}).then(() => true).catch(() => false)) {
      await input.fill('E2E seven panels ' + Date.now());
      await input.press('Enter');
    }
    await expect(modal).toBeHidden();
  } else {
    const project = await page.evaluate(() =>
      (window.electronAPI as unknown as Workspace).binding.newProject({name: 'E2E seven panels'}));
    expect(project.success).toBe(true);
    expect(project.projectId).toBeTruthy();
  }
  const readTracks = () => page.evaluate(async () => {
    const api = window.electronAPI as unknown as Workspace;
    const {tracks} = await api.projectBinding.getTracks();
    return Promise.all(tracks.map(async t => {
      const {notes} = await api.pluginHost.invoke(t.pluginId, 'readMidiNotes', [t.id], t.sceneId);
      return {id: t.id, plugin: t.pluginId, voice: t.meta?.presetId, role: t.role, notes};
    }));
  });
  expect(await readTracks()).toHaveLength(0);
  const prompt = '4 bars minor funk 120 bpm';
  await page.getByTestId('contract-description-input').fill(prompt);
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-display')).toBeVisible({timeout: 90000});
  await expect(page.getByTestId('chord-beat-0-0')).toHaveText(/^[A-G]/);
  await expect(page.getByText(prompt, {exact:false}).first()).toBeVisible({timeout:90000});
  if (signedIn) expect(calls, 'Contract generation').toContain(200);

  for (const [panel, plugin, description] of parts) {
    await test.step('Generate ' + panel, async () => {
      console.log('Generating', panel);
      const before = calls.length;
      const section = page.getByTestId('accordion-section-' + panel);
      const header = section.locator('[aria-expanded]').first();
      if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
      await section.getByRole('button', {name:/^add\b/i}).first().click();
      const input = section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first();
      await input.fill(description);
      // Keep the minimum supported voice count. Bass may split automatically.
      if (['ensemble','arp','pad'].includes(plugin)) {
        await section.getByTestId(plugin + '-voice-count').selectOption({index: 0});
      }
      const generate = section.getByRole('button', {name:/^(create|generate)$/i}).first();
      await expect(generate).toBeEnabled();
      await generate.click();
      const confirm = page.locator('[data-testid*=regenerate-confirm][data-testid$=overlay]').first();
      if (await confirm.waitFor({timeout: 700}).then(() => true).catch(() => false)) {
        await confirm.getByRole('button', {name:/confirm|replace|continue|yes|ok|create|regenerate/i}).first().click();
      }
      await expect.poll(async () => {
        const rows = (await readTracks()).filter(t => t.plugin === '@signalsandsorcery/' + plugin + '-generator');
        const status = calls.slice(before).find(n => n >= 400);
        if (status) throw new Error(panel + ' generation returned HTTP ' + status);
        return rows.length >= (plugin === 'ensemble' ? 2 : 1) &&
          rows.every(t => t.notes?.length > 0 && !!t.voice);
      }, {timeout: signedIn ? 180000 : 15000, message: panel + ' must persist MIDI and a playable voice'}).toBe(true);
      if (signedIn) expect(calls.slice(before)).toContain(200);
      // Shuffle the sound with the actual shared TrackRow control. A split
      // generator can have multiple voices, so verify the complete MIDI set.
      const generated = await readTracks();
      const rows = generated.filter(t => t.plugin === '@signalsandsorcery/' + plugin + '-generator');
      const buttons = section.getByTestId('sdk-shuffle-button');
      await expect(buttons.first()).toBeEnabled({ timeout: 5000 });
      await buttons.first().click();
      await expect.poll(async () => (await readTracks()).some(t =>
        rows.some(old => t.id === old.id && t.voice && t.voice !== old.voice)
      ), { timeout: 5000, message: panel + ' Shuffle must change a voice' }).toBe(true);
      expect((await readTracks()).map(({id,notes}) => ({id,notes})))
        .toEqual(generated.map(({id,notes}) => ({id,notes})));
    });
  }
  if (signedIn) expect(calls.length).toBeGreaterThanOrEqual(8);
  const tracks = await readTracks();
  for (const t of tracks) {
    console.log(t.plugin, t.voice, t.notes.length, 'notes, first beat', Math.min(...t.notes.map(n => n.startBeat)));
    expect(t.notes.length).toBeGreaterThan(0);
    expect(t.notes.every(n => Number.isInteger(n.pitch) && n.pitch >= 0 && n.pitch <= 127 &&
      Number.isFinite(n.startBeat) && n.startBeat >= 0 && Number.isFinite(n.durationBeats) &&
      n.durationBeats > 0 && n.velocity > 0 && n.velocity <= 127)).toBe(true);
    if (process.env.WEB_STUDIO_SAMPLER === '1' && t.plugin.endsWith('/drum-generator')) {
      expect(t.voice).toMatch(/^grimoire:kick-/);
    } else if (process.env.WEB_STUDIO_SAMPLER === '1' && t.plugin.endsWith('/instrument-generator')) {
      expect(t.voice).toMatch(/^grimoire:studio-winds-/);
    } else if (t.plugin.endsWith('/drum-generator')) expect(t.voice).toMatch(/^web-drum-kit(-deep|-bright)?$/);
    else expect(getWebSynthPresetById(String(t.voice))).toBeTruthy();
    if (process.env.WEB_STUDIO_SAMPLER !== '1' && t.plugin.endsWith('/instrument-generator')) {
      expect(['lead-soft-sine','keys-glass-fm']).toContain(t.voice);
    }
  }
  await page.reload();
  await page.waitForFunction(() => !!window.electronAPI?.projectBinding);
  expect(await readTracks()).toEqual(tracks);
  expect(tracks.length).toBeLessThanOrEqual(10);
  const total = 2 ** tracks.length;
  // Delayed entrances count toward every subset that includes that track.
  test.setTimeout(15 * 60_000 + total * 5000);
  const ids = tracks.map(t => t.id);
  await page.evaluate(() => {
    const taps = new Map<string, AnalyserNode>();
    Object.assign(window, {
      __SAS_TEST_TRACK_METER__(id: string, bus: GainNode) {
        let node = taps.get(id);
        if (!node) {
          node = bus.context.createAnalyser();
          node.fftSize = 2048;
          node.connect(bus);
          taps.set(id, node);
        }
        return node;
      },
      trackMeters: taps,
    });
  });
  // First prove each individual output, then every subset, including the
  // empty and all-on controls. A loud channel cannot hide a missing one.
  const masks = [...new Set([0, ...ids.map((_,i) => 2 ** i), total - 1,
    ...Array.from({length: total}, (_,i) => i)])];
  for (let offset = 0; offset < masks.length; offset += 16) {
    const chunk = masks.slice(offset, offset + 16);
    const result = await page.evaluate(async ({ids,chunk}) => {
      const api = window.electronAPI as unknown as Workspace;
      const win = window as unknown as {
        trackMeters: Map<string, AnalyserNode>;
        __SAS_BROWSER_AUDIO__: {
          stop(): void; play(): Promise<{success:boolean}>; setMuted(v:boolean):void;
          setMetronomeEnabled(v:boolean): void; getLevels(): {left:number;right:number};
        };
      };
      const player = win.__SAS_BROWSER_AUDIO__;
      player.setMetronomeEnabled(false);
      player.setMuted(false);
      const buf = new Float32Array(2048);
      for (const mask of chunk) {
        player.stop();
        for (const tap of win.trackMeters.values()) tap.disconnect();
        win.trackMeters.clear();
        for (const [i,id] of ids.entries()) {
          const muted = !(mask & (1 << i));
          if (!(await api.trackControl.setMute(id, muted)).success) throw Error('Mute rejected');
        }
        if (!(await player.play()).success) throw Error('Playback rejected');
        let heard = 0;
        let rms = 0;
        const start = performance.now();
        do {
          await new Promise(resolve => setTimeout(resolve, 12));
          const levels = player.getLevels();
          rms = Math.max(rms, levels.left, levels.right);
          for (const [id, tap] of win.trackMeters) {
            tap.getFloatTimeDomainData(buf);
            if (buf.some(v => Math.abs(v) > 0.0001)) heard |= 1 << ids.indexOf(id);
          }
          if ((heard & ~mask) !== 0) break;
          if (performance.now()-start >= (mask ? 120 : 500) && heard === mask && (!mask || rms > 0.0001)) break;
        } while (performance.now()-start < 4500);
        player.stop();
        if (heard !== mask || !Number.isFinite(rms) || (mask ? rms <= 0.0001 : rms !== 0)) {
          return {mask, heard, rms};
        }
      }
      return null;
    }, {ids,chunk});
    expect(result, 'Track bitmask and master signal must agree').toBeNull();
    console.log('Playback checks', offset + chunk.length, '/', total);
  }
  await errors.assertClean();
});

test('live Web Clerk opens the project selector on the workstation without manual refresh @web', async ({webContext, webLabUrl}) => {
  test.skip(process.env.WEB_STUDIO_LIVE_LOGIN !== '1', 'Dedicated E2E account required');
  const page = await webContext.newPage();
  await signIn(page, new URL('/studio#/workstation', webLabUrl).href, true);
  await expect(page.getByTestId('signup-gate-modal')).toHaveCount(0);
  await expect(page.getByTestId('project-binding-modal')).toBeVisible();
  await expect(page).toHaveURL(/#\/workstation$/);
});
