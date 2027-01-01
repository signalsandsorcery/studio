import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { WINDOWS } from './this-computer';
import { allow, compose, flac, heard, panel, PARTS, pitchOf, play, tone, tool, type Studio } from './tones';

/** An agent with the files of a musician on Desktop: their own sounds as a library, and samples for one project. Heard, or read from the disk. */

const DRUMS = '@signalsandsorcery/drum-generator', INSTRUMENTS = '@signalsandsorcery/instrument-generator', LOOPS = '@signalsandsorcery/loops';
const RATE = 48_000;
type Pack = { packId: string; displayName: string; fileCount: number };
type Api = Studio & { electronAPI: { invoke(channel: string): Promise<{ packs?: Pack[] }> } };

const packs = async (page: Page): Promise<Pack[]> => (await page.evaluate(() => (window as unknown as Api).electronAPI.invoke('user-samples:list-packs'))).packs ?? [];
const pitch = async (page: Page, trackId: string): Promise<number> => {
  const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
  return pitchOf(fileURLToPath((audio as { url: string }).url));
};
/** A call that must be refused, and the words it is refused with. */
const refused = async (page: Page, method: string, params: Record<string, unknown>): Promise<string> => {
  const { result, error } = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  expect(result?.success, method).not.toBe(true);
  return `${result?.error ?? error} ${result?.message ?? ''}`;
};

/** A click on every beat, for eight seconds. */
function clicks(bpm: number): Buffer {
  const wav = tone(1000, 0, 8);
  for (let at = 0; at < 8; at += 60 / bpm) {
    for (let n = 0; n < 480; n++) wav.writeInt16LE(Math.round(20_000 * Math.exp(-n / 80) * Math.sin(n / 3)), 44 + (Math.round(at * RATE) + n) * 2);
  }
  return wav;
}

test.describe('A musician\'s files, by tools, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  for (const [kind, plugin, folder] of [['instruments', INSTRUMENTS, 'Bass'], ['drums', DRUMS, 'Kick']] as const) {
    test(`a folder of ${kind} becomes a library by tools, a track plays from it, and it is backed up, removed and brought back`, async ({ page, electronApp }, info) => {
      await allow(electronApp);
      const name = `Mine ${kind} ${Date.now()}`, source = info.outputPath(name), first = info.outputPath('first.wav'), zip = info.outputPath('mine.zip');
      mkdirSync(join(source, folder), { recursive: true });
      if (kind === 'drums') {
        const damaged = readFileSync(flac(join(source, folder, 'Own C4.flac'), 480));
        damaged[Math.floor(damaged.length / 2)] ^= 0xff;
        writeFileSync(join(source, folder, 'Hurt.flac'), damaged);
      } else {
        writeFileSync(join(source, folder, 'Own C4.wav'), tone(480, 0.1));
        writeFileSync(join(source, folder, 'Hurt.wav'), tone(480, 0.1).subarray(0, 30)); // not even its header
      }
      writeFileSync(first, tone(240, 0.1));
      const { sceneId } = await compose(page, file => file, []);
      const { id } = await panel(page, plugin, sceneId, 'createTrack', { name: 'Low', role: kind === 'drums' ? 'kick' : 'bass' }) as { id: string };
      if (kind === 'drums') await panel(page, plugin, sceneId, 'setTrackDrumKit', id, { samplePath: first });
      else await panel(page, plugin, sceneId, 'setTrackInstrumentSampler', id, { name: 'First', zones: [{ samplePath: first, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, plugin, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
      const before = await pitch(page, id);

      const scan = await tool(page, 'user_sample_scan', { sourcePath: source, kind }) as { scanId: string; groups: { sourceFolder: string; suggestedRole: string | null; fileCount: number }[]; validTargets: string[] };
      expect(scan.groups).toMatchObject([{ fileCount: 2 }]);
      const role = scan.groups[0]!.suggestedRole ?? '';
      expect(scan.validTargets, 'the folder is known by its name').toContain(role);
      expect((await packs(page)).map(pack => pack.displayName), 'looking changes nothing').not.toContain(name);
      const { warnings } = await tool(page, 'user_sample_import', { scanId: scan.scanId, packName: name, folderRoles: { [scan.groups[0]!.sourceFolder]: role } });
      expect(warnings, 'only the damaged file is left out, by its name').toEqual([expect.stringMatching(/^Left out: "Hurt\.(flac|wav)" is damaged/)]);
      const own = async () => (await packs(page)).filter(pack => pack.displayName === name);
      expect(await own()).toMatchObject([{ fileCount: 1 }]);
      const { packId } = (await own())[0]!;
      try {
        rmSync(source, { recursive: true });
        await panel(page, plugin, sceneId, 'setTrackRole', id, role);
        await tool(page, `plugin:${plugin}:${kind === 'drums' ? 'shuffle_drum_sample' : 'shuffle_instrument'}`, { track: id });
        expect(Math.abs(await pitch(page, id) - 2 * before), 'the track plays the sound of the library').toBeLessThanOrEqual(2);

        await tool(page, 'user_sample_backup', { output: zip });
        expect(readFileSync(zip).subarray(0, 2).toString(), 'a zip').toBe('PK');
        await tool(page, 'user_sample_remove', { packId });
        expect(await own(), 'removed').toEqual([]);
        await tool(page, 'user_sample_put_back', { packId });
        expect(await own(), 'put back').toMatchObject([{ packId, fileCount: 1 }]);
        await tool(page, 'user_sample_remove', { packId, again: true });
        await tool(page, 'user_sample_purge_removed', {});
        expect(await own(), 'deleted for good').toEqual([]);
        expect((await tool(page, 'user_sample_list', { again: Math.random() })).removed).toEqual([]);
        await tool(page, 'user_sample_restore', { input: zip });
        expect(await own(), 'and back').toMatchObject([{ fileCount: 1 }]);
        expect(Math.abs(await pitch(page, id) - 2 * before), 'the song kept its sound').toBeLessThanOrEqual(2);
      } finally {
        for (const pack of await own()) await tool(page, 'user_sample_remove', { packId: pack.packId, again: Math.random() });
        await tool(page, 'user_sample_purge_removed', { again: Math.random() });
      }
    });
  }

  test('of a folder of loops, those at a tempo come into the project; one that is used stays, and one that is not used can go', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const folder = info.outputPath('loops');
    mkdirSync(folder);
    writeFileSync(join(folder, 'steady.wav'), clicks(120));
    writeFileSync(join(folder, 'slow.wav'), clicks(90));
    const { sceneId } = await compose(page, file => file, []);
    const finished = async (jobId: unknown) => {
      let job: Record<string, unknown> = {};
      await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
      return job;
    };

    const scan = await tool(page, 'scan_audio_directory', { rootPath: folder });
    const answer = JSON.stringify(scan.jobId ? await finished(scan.jobId) : scan);
    for (const [name, bpm] of [['steady', 120], ['slow', 90]] as const) {
      const found = new RegExp(`${name}\\.wav"[^}]*?"bpm":([\\d.]+)`).exec(answer);
      expect(Math.abs(Number(found?.[1]) - bpm), `${name}: ${answer.slice(0, 600)}`).toBeLessThan(2);
    }
    const imported = JSON.stringify(await finished((await tool(page, 'import_samples_by_criteria', { rootPath: folder, bpm: 120 })).jobId));
    const ids = [...new Set(imported.match(/core-sample:[0-9a-f]{64}/g) ?? [])];
    expect(ids, imported.slice(0, 600)).toHaveLength(1);
    rmSync(folder, { recursive: true });

    const { trackId } = await tool(page, 'add_sample_track', { sampleId: ids[0] });
    await play(page);
    expect((await heard(page)).swing, 'one mono file, on both sides').toBeLessThan(1);
    const peak = () => page.evaluate(async () => {
      let most = -120;
      for (const begun = performance.now(); performance.now() - begun < 2500; await new Promise(next => setTimeout(next, 20))) {
        most = Math.max(most, (await (window as unknown as Studio).electronAPI.masterMonitor.getLevels()).leftDb);
      }
      return most;
    });
    expect(await peak(), 'the loop is heard, from the project\'s own copy').toBeGreaterThan(-30);
    expect(await refused(page, 'remove_project_sample', { sampleId: ids[0] }), 'it is in use').toContain('sample_in_use');
    expect(await peak(), 'and plays on').toBeGreaterThan(-30);
    await panel(page, LOOPS, sceneId, 'deleteSampleTrack', trackId);
    await tool(page, 'remove_project_sample', { sampleId: ids[0], again: 1 });
    expect(await refused(page, 'add_sample_track', { sampleId: ids[0], again: 1 }), 'the project has it no more').toMatch(/not.found|no.*sample/i);
  });

  test('the import and the sync of the sample library are refused in words, and nothing is changed', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const folder = info.outputPath('breaks');
    mkdirSync(folder);
    writeFileSync(join(folder, 'break.wav'), tone(480, 0.1));
    const { sceneId, ids: [synth] } = await compose(page, file => info.outputPath(file), [PARTS[0]]);
    expect(sceneId).toBeTruthy();
    const state = async () => ({
      packs: await packs(page), found: await tool(page, 'search_samples', { limit: 50, nonce: Math.random() }),
      steps: (await tool(page, 'sas_history_list', { nonce: Math.random() })).history, pitch: await pitch(page, synth!), files: readdirSync(folder),
    });
    const before = await state();
    expect(before.steps, 'the song\'s own steps').not.toHaveLength(0);
    for (const [name, params] of [['library_import_directory', { path: folder }], ['library_sync', {}]] as const) {
      const words = await refused(page, name, params);
      expect(words, name).toContain('library_import_not_on_new_engine');
      expect(words, name).toContain("isn't available yet; add the file to a track directly");
    }
    expect(await state()).toEqual(before);
  });

  test('a text is written, added to, found and read, and a program is run, by tools', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, file => file, []);
    expect(sceneId).toBeTruthy();
    const file = info.outputPath('words.txt'), copy = info.outputPath('copy.txt');
    await tool(page, 'fs_write_file', { path: file, content: 'Föhn\n' });
    await tool(page, 'fs_write_file', { path: file, content: 'and rain\n', mode: 'append' });
    expect(readFileSync(file, 'utf8')).toBe('Föhn\nand rain\n');
    writeFileSync(file, 'Snow\n'); // by someone else
    expect((await tool(page, 'fs_read_file', { path: file })).content).toBe('Snow\n');
    const { matches } = await tool(page, 'fs_search', { rootPath: info.outputPath(), namePattern: '*.txt' }) as { matches: { path: string }[] };
    expect(matches.map(({ path }) => path.split(/[\\/]/).at(-1))).toEqual(['words.txt']);
    await tool(page, 'shell_exec', WINDOWS ? { command: process.execPath, args: ['-e', 'fs.copyFileSync(...process.argv.slice(1))', file, copy] } : { command: '/bin/cp', args: [file, copy] });
    expect(existsSync(copy) && readFileSync(copy, 'utf8')).toBe('Snow\n');
  });
});
