import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import type { Page } from '@playwright/test';
import { isolated } from './isolated-profile';
import { digestWav, type WavDigest } from '../flows/wav-digest';

/*
 * Native Desktop scenarios the authoring flow does not cover: project-level undo and redo of a Core edit, a scene
 * switch, close and reopen from the package on disk, a freeze that renders and its unfreeze, and an export compared
 * as decoded audio against a pinned reference digest. Every step goes through the real IPC and the real Core; only
 * the disposable native runner runs them (`isolated`, ./isolated-profile).
 */

type ToolResult = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
/** `tools:execute` wraps the tool's own answer in `result`; a call that threw has an `error` and no `result`. */
type ToolReply = { success: boolean; error?: string; result?: ToolResult };
type Scene = { id: string; displayName: string };
type Project = { id: string; path: string; tempo: number; scenes: Scene[]; active_scene_id: string | null };
type Studio = Window & { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; kind: string } }>;
  };
  projectBinding: { getCurrentProject(): Promise<{ success: boolean; project: Project }> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<ToolReply> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean; error?: string }> };
} };

/** One tool call through the renderer's real IPC (`tools:execute`); a refusal fails the test with its words. */
async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(({ m, p }) => (window as unknown as Studio).electronAPI.tools.execute(m, p), { m: method, p: params });
  const result = reply.result;
  expect(result?.success, `${method}: ${result?.error ?? result?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return result?.changes ?? {};
}

/** A finished job's own tool answer, when it is one. */
function isToolResult(value: unknown): value is ToolResult {
  return typeof value === 'object' && value !== null && 'success' in value && typeof value.success === 'boolean';
}

/** A tool that may answer with an async job (`changes.jobId`): wait for it to finish and return its own changes. */
async function settled(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const started = await tool(page, method, params);
  if (typeof started.jobId !== 'string') return started;
  for (let round = 0; round < 6; round++) {
    const job = await tool(page, 'wait_for_job', { jobId: started.jobId, timeoutSeconds: 25 });
    if (job.status === 'running' || job.status === 'queued') continue;
    expect(job.status, `${method} job: ${String(job.error ?? '')}`).toBe('completed');
    const result = isToolResult(job.result) ? job.result : undefined;
    expect(result?.success, `${method} job result: ${result?.error ?? ''}`).toBe(true);
    return result?.changes ?? {};
  }
  throw Error(`${method} job ${started.jobId} did not finish in 150 s`);
}

async function project(page: Page): Promise<Project> {
  const r = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject());
  expect(r.success).toBe(true);
  return r.project;
}

/** A fixed four-note phrase: the same input on every run, so the render is comparable. */
const PHRASE = [60, 64, 67, 72].map((pitch, i) => ({ pitch, startBeat: i, durationBeats: 1, velocity: 100 }));

/** A scene with one synth track holding PHRASE; returns their ids. */
async function sceneWithPhrase(page: Page, name: string): Promise<{ sceneId: string; trackId: string }> {
  const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
  await tool(page, 'scene_activate', { sceneId });
  const trackId = String((await tool(page, 'dsl_track_create', { name: 'Lead', role: 'keys', sceneId })).trackId);
  await tool(page, 'midi_write_notes', { track: trackId, notes: PHRASE });
  return { sceneId, trackId };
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

  test('freeze renders a stem with sound, and unfreeze removes it', async ({ page }) => {
    const { trackId } = await sceneWithPhrase(page, 'Verse');
    const frozen = await settled(page, 'track_freeze', { track: trackId });
    expect(frozen).toMatchObject({ trackId, frozen: true });
    const stem = digestWav(await fs.readFile(String(frozen.wavPath)));
    expect(stem.frames).toBeGreaterThan(0);
    expect(Math.max(...stem.peak), 'the frozen stem is silent').toBeGreaterThan(0);
    const thawed = await settled(page, 'track_unfreeze', { track: trackId });
    expect(thawed).toMatchObject({ trackId, frozen: false });
  });

  test('export decodes to the pinned reference audio', async ({ page }, info) => {
    await sceneWithPhrase(page, 'Verse');
    const out = info.outputPath('verse.wav');
    const exported = await settled(page, 'export_audio', { output: out, sceneName: 'Verse', overwrite: true });
    expect(exported.outputPath).toBe(out);
    const got = digestWav(await fs.readFile(out));
    expect(Math.max(...got.peak), 'the export is silent').toBeGreaterThan(0);
    const key = `${process.platform}-${process.arch}`;
    const pinned = JSON.parse(await fs.readFile(REFERENCE, 'utf8').catch(() => '{}')) as Record<string, WavDigest>;
    await fs.writeFile(info.outputPath('digest.json'), JSON.stringify({ [key]: got }, null, 2) + '\n');
    expect(pinned[key], `no reference for ${key}: pin digest.json from three identical isolated runs`).toBeDefined();
    expect(got).toEqual(pinned[key]);
  });
});
