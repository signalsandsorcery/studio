import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import type { ElectronApplication, Page } from '@playwright/test';
import { isolated } from './isolated-profile';
import { digestWav, sineWav, type WavDigest } from '../flows/wav-digest';

/*
 * Native Desktop scenarios the authoring flow does not cover: project-level undo and redo of a Core edit, a scene
 * switch, close and reopen from the package on disk, a freeze that renders and its unfreeze, an export approved or
 * declined on its sheet, and the export compared as decoded audio against a pinned reference digest. Every step goes
 * through the real IPC and the real Core; only the disposable native runner runs them (`isolated`, ./isolated-profile).
 *
 * The sound: a disposable profile has no plugin and no sample pack, so a new track makes no sound and the Core
 * rightly refuses to freeze it. The scenarios that need sound give the track the built-in sampler with one generated
 * tone (`sineWav`), which every profile has. A red here never means "this machine has no presets".
 */

type ToolResult = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string; remediation?: Record<string, unknown> };
/** `tools:execute` wraps the tool's own answer in `result`; a call that threw has an `error` and no `result`. */
type ToolReply = { success: boolean; error?: string; result?: ToolResult };
type Scene = { id: string; displayName: string };
type Project = { id: string; path: string; tempo: number; scenes: Scene[]; active_scene_id: string | null };
type Studio = Window & { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; kind: string } }>;
  };
  projectBinding: {
    getCurrentProject(): Promise<{ success: boolean; project: Project }>;
    getSceneFreezeStates(): Promise<{ success: boolean; states?: Record<string, { frozen: number; freezable: number }> }>;
  };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<ToolReply> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean; error?: string }> };
} };

/** One tool call through the renderer's real IPC (`tools:execute`); a refusal fails the test with its words. */
async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(({ m, p }) => (window as unknown as Studio).electronAPI.tools.execute(m, p), { m: method, p: params });
  const result = reply.result;
  expect(result?.success, `${method}: ${result?.error ?? result?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return result?.changes ?? {};
}

/** One tool call's own answer, a success or a refusal: for the cases where refusing is the right answer. */
async function answer(page: Page, method: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await page.evaluate(({ m, p }) => (window as unknown as Studio).electronAPI.tools.execute(m, p), { m: method, p: params });
  expect(reply.result, `${method} gave no answer: ${reply.error ?? ''}`).toBeDefined();
  return reply.result!;
}

type Asked = { title: string; buttons: string[] };
/**
 * The approval of an irreversible tool is a native sheet (Electron's `dialog.showMessageBox`), which no test can
 * press. Only that one call is substituted, as authoring-flow substitutes the Save As picker: it answers with the
 * button that carries `label` and keeps what the sheet asked. The gate before it and the answer after it are the
 * app's own. Returns the sheets asked so far.
 */
async function answerApproval(app: ElectronApplication, label: 'Allow' | 'Cancel'): Promise<() => Promise<Asked[]>> {
  await app.evaluate(({ dialog }, label) => {
    const asked: { title: string; buttons: string[] }[] = [];
    (globalThis as { approvalsAsked?: typeof asked }).approvalsAsked = asked;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = (args.length > 1 ? args[1] : args[0]) as { title?: string; buttons?: string[] };
      const buttons = options.buttons ?? [];
      asked.push({ title: options.title ?? '', buttons });
      if (!buttons.includes(label)) throw Error(`The sheet has no ${label} button: ${buttons.join(', ')}`);
      return { response: buttons.indexOf(label), checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  }, label);
  return () => app.evaluate(() => (globalThis as { approvalsAsked?: { title: string; buttons: string[] }[] }).approvalsAsked ?? []);
}
const EXPORT_SHEET: Asked = { title: 'Approve irreversible operation: export_audio', buttons: ['Cancel', 'Allow'] };

/** A finished job's own tool answer, when it is one. */
function isToolResult(value: unknown): value is ToolResult {
  return typeof value === 'object' && value !== null && 'success' in value && typeof value.success === 'boolean';
}

/** A tool that may answer with an async job (`changes.jobId`): wait for it to finish and return the job's own answer. */
async function finished(page: Page, method: string, params: Record<string, unknown>): Promise<ToolResult> {
  const started = await answer(page, method, params);
  const jobId = started.changes?.jobId;
  if (!started.success || typeof jobId !== 'string') return started;
  for (let round = 0; round < 6; round++) {
    const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 25 });
    if (job.status === 'running' || job.status === 'queued') continue;
    if (isToolResult(job.result)) return job.result;
    return { success: job.status === 'completed', error: String(job.error ?? ''), message: `job ${String(job.status)}` };
  }
  throw Error(`${method} job ${jobId} did not finish in 150 s`);
}

/** The same, for a call that must succeed: its changes. */
async function settled(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await finished(page, method, params);
  expect(result.success, `${method}: ${result.error ?? result.message ?? 'refused'}`).toBe(true);
  return result.changes ?? {};
}

async function project(page: Page): Promise<Project> {
  const r = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject());
  expect(r.success).toBe(true);
  return r.project;
}

/** A fixed four-note phrase: the same input on every run, so the render is comparable. */
const PHRASE = [60, 64, 67, 72].map((pitch, i) => ({ pitch, startBeat: i, durationBeats: 1, velocity: 100 }));

/** A scene with one synth track holding PHRASE; returns their ids. The track has no instrument: it makes no sound. */
async function sceneWithPhrase(page: Page, name: string): Promise<{ sceneId: string; trackId: string }> {
  const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
  await tool(page, 'scene_activate', { sceneId });
  const trackId = String((await tool(page, 'dsl_track_create', { name: 'Lead', role: 'keys', sceneId })).trackId);
  await tool(page, 'midi_write_notes', { track: trackId, notes: PHRASE });
  return { sceneId, trackId };
}

/** The same with a sound every profile has: the built-in sampler playing one generated tone over the whole keyboard. */
async function soundingSceneWithPhrase(page: Page, name: string, dir: string): Promise<{ sceneId: string; trackId: string }> {
  const made = await sceneWithPhrase(page, name);
  const samplePath = path.join(dir, 'tone-c4.wav');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(samplePath, sineWav(2, 261.626));
  await tool(page, 'dsl_set_instrument_sampler', { track: made.trackId, name: 'Test tone', zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127 }] });
  return made;
}

/** The document as the app reads it, reduced to what a reopen must keep (ids, names, order, notes). */
async function documentView(page: Page, trackIds: string[]): Promise<unknown> {
  const p = await project(page);
  const notes = [];
  for (const t of trackIds) notes.push((await tool(page, 'midi_read_notes', { track: t })).clips);
  return { tempo: p.tempo, scenes: p.scenes.map(s => [s.id, s.displayName]), active: p.active_scene_id, notes };
}

/** Reference digests, pinned per platform after three consecutive identical isolated runs (never by hand). */
const REFERENCE = path.resolve(__dirname, 'reference/core-export-digest.json');

test.describe('Core lifecycle in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');
  test.setTimeout(180_000);

  test.beforeEach(async ({ page }) => {
    const created = await page.evaluate(async () => {
      const { binding } = (window as unknown as Studio).electronAPI;
      if ((await binding.getState()).boundProject) throw Error('Expected a blank test profile');
      return binding.newProject();
    });
    expect(created.success).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject,
    )).toMatchObject({ kind: 'core', projectId: created.projectId });
  });

  test('undo and redo a Core edit from the project undo stack', async ({ page }) => {
    const before = (await project(page)).scenes.map(s => s.id);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Bridge' })).sceneId);
    expect((await project(page)).scenes.map(s => s.id)).toEqual([...before, sceneId]);
    const undo = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
    expect(undo, undo.error).toMatchObject({ ok: true });
    await expect.poll(async () => (await project(page)).scenes.map(s => s.id)).toEqual(before);
    const redo = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.redo());
    expect(redo, redo.error).toMatchObject({ ok: true });
    await expect.poll(async () => (await project(page)).scenes.map(s => s.id)).toEqual([...before, sceneId]);
  });

  test('switch the active scene and back', async ({ page }) => {
    const a = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    const b = String((await tool(page, 'scene_create', { name: 'Chorus' })).sceneId);
    for (const id of [b, a, b]) {
      await tool(page, 'scene_activate', { sceneId: id });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(id);
    }
  });

  test('close and reopen the package keeps the document', async ({ page }) => {
    const { trackId } = await sceneWithPhrase(page, 'Verse');
    const before = await documentView(page, [trackId]);
    const pkg = (await project(page)).path;
    await tool(page, 'project_close');
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject ?? null)).toBeNull();
    await tool(page, 'project_open', { path: pkg });
    await expect.poll(async () => (await project(page)).path).toBe(pkg);
    expect(await documentView(page, [trackId])).toEqual(before);
  });

  test('freeze renders a stem with sound, and unfreeze removes it', async ({ page }, info) => {
    const { trackId } = await soundingSceneWithPhrase(page, 'Verse', info.outputPath('sound'));
    const frozen = await settled(page, 'track_freeze', { track: trackId });
    expect(frozen).toMatchObject({ trackId, frozen: true });
    // The stem is a file of the package named by its content; the track's freeze state carries the first 12 digits.
    const state = await page.evaluate(id => (window as unknown as Studio).electronAPI.pluginHost
      .invoke('@signalsandsorcery/synth-generator', 'getTrackFreezeState', [id]), trackId) as { freezeId?: string } | null;
    const sha = /^core-([0-9a-f]{12})$/.exec(String(state?.freezeId))?.[1];
    expect(sha, `the freeze state names the stem: ${JSON.stringify(state)}`).toBeTruthy();
    const audio = path.join((await project(page)).path, 'audio');
    const stemFile = (await fs.readdir(audio)).find(file => file.startsWith(sha!));
    expect(stemFile, 'the stem is a file of the package').toBeTruthy();
    const stem = digestWav(await fs.readFile(path.join(audio, stemFile!)));
    expect(stem.frames).toBeGreaterThan(0);
    expect(Math.max(...stem.peak), 'the frozen stem is silent').toBeGreaterThan(0);
    const thawed = await settled(page, 'track_unfreeze', { track: trackId });
    expect(thawed).toMatchObject({ trackId, frozen: false });
  });

  test('a freeze of a track whose instrument makes no sound is refused and the track stays live', async ({ page }) => {
    const { sceneId, trackId } = await sceneWithPhrase(page, 'Verse');
    const refused = await finished(page, 'track_freeze', { track: trackId });
    expect(refused.success, 'a silent stem must not be installed').toBe(false);
    expect(`${refused.error ?? ''} ${refused.message ?? ''}`).toContain('made no sound for its notes');
    const { success, states } = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getSceneFreezeStates());
    expect(success).toBe(true);
    expect(states?.[sceneId], 'the track is not frozen').toMatchObject({ frozen: 0 });
  });

  test('export, approved on its sheet, writes the scene with sound', async ({ page, electronApp }, info) => {
    await soundingSceneWithPhrase(page, 'Verse', info.outputPath('sound'));
    const out = info.outputPath('verse.wav');
    const asked = await answerApproval(electronApp, 'Allow');
    const exported = await settled(page, 'export_audio', { output: out, sceneName: 'Verse', overwrite: true });
    expect(await asked(), 'the sheet asked once, for this export').toEqual([EXPORT_SHEET]);
    expect(exported.outputPath).toBe(out);
    const got = digestWav(await fs.readFile(out));
    expect(got.frames).toBeGreaterThan(0);
    expect(Math.max(...got.peak), 'the export is silent').toBeGreaterThan(0);
  });

  test('export, declined on its sheet, is refused at once and writes nothing', async ({ page, electronApp }, info) => {
    await soundingSceneWithPhrase(page, 'Verse', info.outputPath('sound'));
    const out = info.outputPath('verse.wav');
    const asked = await answerApproval(electronApp, 'Cancel');
    const began = Date.now();
    const refused = await answer(page, 'export_audio', { output: out, sceneName: 'Verse', overwrite: true });
    const took = Date.now() - began;
    expect(refused).toMatchObject({ success: false, error: 'User declined approval', message: 'Operation \'export_audio\' requires approval and was declined', remediation: { category: 'approval_denied', retryable: false } });
    expect(await asked(), 'the sheet asked once, for this export').toEqual([EXPORT_SHEET]);
    // The sheet's own time limit is two minutes: an answer in seconds is the Decline, not the limit.
    expect(took, `the refusal took ${took} ms`).toBeLessThan(10_000);
    await expect(fs.access(out), 'no file was written').rejects.toThrow();
  });

  test('export decodes to the pinned reference audio', async ({ page, electronApp }, info) => {
    const key = `${process.platform}-${process.arch}`;
    const pinned = JSON.parse(await fs.readFile(REFERENCE, 'utf8').catch(() => '{}')) as Record<string, WavDigest>;
    await soundingSceneWithPhrase(page, 'Verse', info.outputPath('sound'));
    const out = info.outputPath('verse.wav');
    await answerApproval(electronApp, 'Allow');
    await settled(page, 'export_audio', { output: out, sceneName: 'Verse', overwrite: true });
    const got = digestWav(await fs.readFile(out));
    await fs.writeFile(info.outputPath('digest.json'), JSON.stringify({ [key]: got }, null, 2) + '\n');
    test.skip(pinned[key] === undefined, `No reference is pinned for ${key} yet: pin this run's digest.json after three consecutive identical isolated runs (reference/README.md).`);
    expect(got).toEqual(pinned[key]);
  });
});
