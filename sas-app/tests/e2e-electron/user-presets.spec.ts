import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { apiReady, openPanel } from '../flows/studio-page';

/*
 * A preset a panel saves is there after the app is quit and started again, and applying it brings back the SOUND:
 * the track is rendered and its pitch measured. Deleted, it is gone after another start. No page is used: every step
 * is a call of the panel's host through the real IPC.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Preset = { id: string; name: string; category: string | null; isBuiltIn: boolean; data: Record<string, unknown> };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { path: string; active_scene_id: string | null } | null }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
} };

const PANEL = '@signalsandsorcery/instrument-generator';
const RATE = 48_000;

async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  const r = reply.result;
  expect(r?.success, `${method}: ${r?.error ?? r?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return r?.changes ?? {};
}

async function panel(page: Page, sceneId: string | null, method: string, args: unknown[], plugin = PANEL): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [plugin, method, args, sceneId] as const);
  if (reply && typeof reply === 'object') expect(reply, `${method}: ${JSON.stringify(reply)}`).not.toHaveProperty('__sasPluginError');
  return reply;
}

const presets = async (page: Page, category?: string) =>
  await panel(page, null, 'getPluginPresets', category === undefined ? [] : [category]) as Preset[];

/** A steady tone of `hz`: a mono 16-bit WAV. */
function toneWav(hz: number): Buffer {
  const frames = RATE * 4;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / RATE)), 44 + i * 2);
  return b;
}

/** The pitch of a rendered tone, from the zero crossings of the second after 0.2 s (left channel). */
function pitchOf(path: string): number {
  const b = readFileSync(path);
  let at = 12, format = 0, channels = 0, rate = 0, bits = 0;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4), size = b.readUInt32LE(at + 4), body = at + 8;
    if (id === 'fmt ') {
      format = b.readUInt16LE(body); channels = b.readUInt16LE(body + 2); rate = b.readUInt32LE(body + 4); bits = b.readUInt16LE(body + 14);
      if (format === 0xfffe) format = b.readUInt16LE(body + 24);
    } else if (id === 'data') {
      const sample = (i: number) => {
        const o = body + i * channels * (bits / 8);
        return format === 3 ? b.readFloatLE(o) : bits === 24 ? b.readIntLE(o, 3) / 2 ** 23 : b.readInt16LE(o) / 2 ** 15;
      };
      const from = Math.round(rate * 0.2);
      let rises = 0, peak = 0;
      for (let i = from; i < from + rate; i++) {
        peak = Math.max(peak, Math.abs(sample(i)));
        if (sample(i - 1) < 0 && sample(i) >= 0) rises++;
      }
      expect(peak, 'the track is heard').toBeGreaterThan(0.01);
      return rises;
    }
    at = body + size + (size % 2);
  }
  throw Error(`${path} holds no audio`);
}

test.describe('User presets in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('saved, listed after a restart and applied, it is the saved sound; deleted, it stays gone', async ({ page, electronApp }, info) => {
    const low = info.outputPath('low.wav'), high = info.outputPath('high.wav');
    writeFileSync(low, toneWav(480));
    writeFileSync(high, toneWav(960));
    const sound = (name: string, samplePath: string) => ({ name, zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }] });

    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const project = async (p: Page) => (await p.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
    await expect.poll(async () => (await project(page))?.active_scene_id).toBe(sceneId);
    const track = (await panel(page, sceneId, 'createTrack', [{ name: 'Tone', role: 'pads' }]) as { id: string }).id;
    await panel(page, sceneId, 'setTrackInstrumentSampler', [track, sound('Low', low)]);
    await panel(page, sceneId, 'writeMidiClip', [track, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] }]);
    const pitch = async (p: Page) => {
      const { audio } = await tool(p, 'sas_render_preview', { trackId: track, refresh: true, nonce: Math.random() });
      return pitchOf(fileURLToPath((audio as { url: string }).url));
    };
    expect(Math.abs(await pitch(page) - 480)).toBeLessThanOrEqual(2);

    // The name is the user's own words, and never a path.
    const name = '../Low / warm: 50%';
    const saved = await panel(page, sceneId, 'savePluginPreset', [{ name, category: 'Tones', data: sound('Low', low) }]) as Preset;
    expect(saved).toMatchObject({ name, category: 'Tones', isBuiltIn: false, data: sound('Low', low) });

    // Another sound on the track, so that only the preset can bring the first one back.
    await panel(page, sceneId, 'setTrackInstrumentSampler', [track, sound('High', high)]);
    expect(Math.abs(await pitch(page) - 960)).toBeLessThanOrEqual(2);
    const path = (await project(page))!.path;
    await tool(page, 'project_close');

    let app = electronApp;
    try {
      const second = await restartApp(app);
      app = second.newApp;
      await second.newPage.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);
      // Listed with no project open: a preset belongs to the panel, not to a project.
      const listed = (await presets(second.newPage, 'Tones')).find(p => p.id === saved.id);
      expect(listed).toEqual(saved);
      await tool(second.newPage, 'project_open', { path });
      await expect.poll(async () => (await project(second.newPage))?.path).toBe(path);
      await tool(second.newPage, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(second.newPage))?.active_scene_id).toBe(sceneId);
      expect(Math.abs(await pitch(second.newPage) - 960), 'before it is applied').toBeLessThanOrEqual(2);
      await panel(second.newPage, sceneId, 'setTrackInstrumentSampler', [track, listed!.data]);
      expect(Math.abs(await pitch(second.newPage) - 480), 'applied: the saved sound').toBeLessThanOrEqual(2);
      await panel(second.newPage, sceneId, 'deletePluginPreset', [saved.id]);

      const third = await restartApp(app);
      app = third.newApp;
      await third.newPage.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);
      expect((await presets(third.newPage)).filter(p => p.id === saved.id)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('the tools save a track\'s sound by name and put it on a track of another project', async ({ page, electronApp }, info) => {
    const DRUMS = '@signalsandsorcery/drum-generator';
    const low = info.outputPath('low.wav'), high = info.outputPath('high.wav');
    writeFileSync(low, toneWav(480));
    writeFileSync(high, toneWav(960));
    /** A new project with one drum track that plays `samplePath`. */
    const drumTrack = async (samplePath: string) => {
      expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
      const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project?.active_scene_id).toBe(sceneId);
      const id = (await panel(page, sceneId, 'createTrack', [{ name: 'Tone', role: 'drums' }], DRUMS) as { id: string }).id;
      await panel(page, sceneId, 'setTrackDrumKit', [id, { samplePath }], DRUMS);
      await panel(page, sceneId, 'writeMidiClip', [id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] }], DRUMS);
      return id;
    };
    const pitch = async (trackId: string) => {
      const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
      return pitchOf(fileURLToPath((audio as { url: string }).url));
    };
    const name = `Low ${Date.now()}`;
    const saved = async (track: string) => ((await tool(page, 'dsl_saved_sound_list', { track })).sounds as { name: string }[]).map(s => s.name);

    const first = await drumTrack(low);
    const heard = await pitch(first);
    await tool(page, 'dsl_saved_sound_save', { track: first, name });

    const second = await drumTrack(high);
    expect(Math.abs(await pitch(second) - 2 * heard), 'another sound').toBeLessThanOrEqual(2);
    expect(await saved(second)).toContain(name);
    await tool(page, 'dsl_saved_sound_apply', { track: second, name });
    expect(Math.abs(await pitch(second) - heard), 'the saved sound').toBeLessThanOrEqual(2);

    // It cannot be undone, so the app asks first: a native sheet, answered here as the user would.
    await electronApp.evaluate(({ dialog }) => {
      const seen: string[] = [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { buttons = [], message } = args[args.length - 1] as { buttons?: string[]; message: string };
        (globalThis as { soundApprovals?: string[] }).soundApprovals = seen;
        seen.push(message);
        return { response: buttons.indexOf('Allow'), checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    await tool(page, 'dsl_saved_sound_delete', { track: second, name });
    expect(await electronApp.evaluate(() => (globalThis as { soundApprovals?: string[] }).soundApprovals ?? []), 'deleting asks once').toHaveLength(1);
    expect(await saved(second)).not.toContain(name);
    expect(Math.abs(await pitch(second) - heard), 'the track keeps it').toBeLessThanOrEqual(2);
  });

  test('in the panel: saved by name with Enter, found by the search, put on another track, renamed and deleted', async ({ page, electronApp }, info) => {
    const INSTRUMENTS = '@signalsandsorcery/instrument-generator';
    const low = info.outputPath('low.wav'), high = info.outputPath('high.wav');
    writeFileSync(low, toneWav(480));
    writeFileSync(high, toneWav(960));
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const project = async (p: Page) => (await p.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
    await expect.poll(async () => (await project(page))?.active_scene_id).toBe(sceneId);
    // Without a description the scene opens its Contract section, over the panel.
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    const ids: string[] = [];
    for (const [name, samplePath] of [['Low', low], ['High', high]]) {
      const id = (await panel(page, sceneId, 'createTrack', [{ name, role: 'pads' }], INSTRUMENTS) as { id: string }).id;
      const sound = { displayName: name, instrumentId: null, zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }] };
      await panel(page, sceneId, 'setTrackInstrumentSampler', [id, { name, zones: sound.zones }], INSTRUMENTS);
      // The panel's own record of the sound it chose; the app reads a track's sound from it.
      await panel(page, sceneId, 'setSceneData', [sceneId, `track:${id}:soundHistory`, { entries: [{ label: name, descriptor: sound }], cursor: 0 }], INSTRUMENTS);
      await panel(page, sceneId, 'writeMidiClip', [id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] }], INSTRUMENTS);
      ids.push(id);
    }
    const pitch = async (p: Page, trackId: string) => {
      const { audio } = await tool(p, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
      return pitchOf(fileURLToPath((audio as { url: string }).url));
    };
    const heard = await pitch(page, ids[0]);
    expect(Math.abs(await pitch(page, ids[1]) - 2 * heard), 'another sound').toBeLessThanOrEqual(2);
    const drawer = async (p: Page, n: number) => {
      const row = p.getByTestId('sdk-track-row-wrapper').nth(n);
      await row.getByTestId('sdk-plugin-button').click();
      await row.getByTestId('sdk-drawer-tab-import').click();
      await expect(row.getByTestId('sdk-my-sounds')).toBeVisible();
      return row;
    };

    await page.reload();
    await apiReady(page);
    await openPanel(page, 'instruments');
    await expect(page.getByTestId('sdk-track-row-wrapper')).toHaveCount(2);
    const name = `Air ${Date.now()}`, renamed = `${name} two`;
    const first = await drawer(page, 0);
    await first.getByTestId('sdk-save-sound').click();
    await page.keyboard.type(name);
    await page.keyboard.press('Enter');
    await expect(first.getByTestId('sdk-my-sound-apply').filter({ hasText: name })).toBeVisible();
    const path = (await project(page))!.path;
    await tool(page, 'project_close');

    const { newApp, newPage } = await restartApp(electronApp);
    try {
      await newPage.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);
      await tool(newPage, 'project_open', { path });
      await tool(newPage, 'scene_activate', { sceneId });
      // A project that was just opened opens its Contract section half a second later, over the panel.
      await newPage.reload();
      await apiReady(newPage);
      await openPanel(newPage, 'instruments');
      await expect(newPage.getByTestId('sdk-track-row-wrapper')).toHaveCount(2);
      const second = await drawer(newPage, 1);
      await second.getByTestId('sdk-sound-search').fill(name.toLowerCase());
      await expect(second.getByTestId('sdk-my-sound-apply')).toHaveCount(1);
      await second.getByTestId('sdk-my-sound-apply').click();
      await expect.poll(async () => Math.abs(await pitch(newPage, ids[1]) - heard), { message: 'the saved sound' }).toBeLessThanOrEqual(2);
      await tool(newPage, 'user_undo');
      await expect.poll(async () => Math.abs(await pitch(newPage, ids[1]) - 2 * heard), { message: 'undone' }).toBeLessThanOrEqual(2);

      await second.getByTestId('sdk-my-sound').click({ button: 'right', position: { x: 10, y: 10 } });
      await second.getByTestId('sdk-my-sound-menu-rename').click();
      await newPage.keyboard.type(renamed);
      await newPage.keyboard.press('Enter');
      await expect(second.getByTestId('sdk-my-sound-apply')).toHaveText(renamed);
      await second.getByTestId('sdk-my-sound-more').click();
      await second.getByTestId('sdk-my-sound-menu-delete').click();
      await second.getByTestId('sdk-my-sound-delete-ok').click();
      await expect(second.getByTestId('sdk-my-sound')).toHaveCount(0);
      expect((await panel(newPage, null, 'getPluginPresets', ['Sounds'], INSTRUMENTS) as Preset[]).filter(p => p.name === renamed)).toEqual([]);
    } finally {
      await newApp.close();
    }
  });
});
