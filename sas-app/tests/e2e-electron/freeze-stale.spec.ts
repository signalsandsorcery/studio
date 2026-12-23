import { expect, test } from './fixtures/electron-fixture';
import type { Page } from '@playwright/test';
import { isolated } from './isolated-profile';

/*
 * A frozen stem is marked stale after a change that invalidates it, and only then (ruled 2026-12-22: a stem rendered
 * at another tempo or length is marked stale and re-rendered on demand). Every step goes through the real IPC, the
 * real freeze and the real Core: the tempo tool, the freeze tool, the state read the freeze badge uses, undo, and a
 * close and reopen of the package. The table of every invalidating and harmless change is the Jest file
 * src/main/services/__tests__/core-freeze-stale.test.ts.
 *
 * The frozen track holds no notes, so the case needs no instrument that sounds: a freeze of a track with notes is
 * refused when its render is silent, and this runner scans no plugins. The stale rule does not read the notes' sound.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
/** `tools:execute` wraps the tool's own answer in `result`; a call that threw has none. */
type Reply = { success: boolean; error?: string; result?: Result };
/** `freezeId` names the rendered stem by its content: another render of other audio has another id. */
type FreezeState = { frozen: boolean; stale: boolean; staleReasons?: string[]; freezeId?: string };
type Project = { path: string; tempo: number; active_scene_id: string | null };
type Studio = { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; kind: string } }>;
  };
  projectBinding: { getCurrentProject(): Promise<{ success: boolean; project: Project }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<Reply> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean; error?: string }> };
} };

/** One tool call through the renderer's real IPC; a refusal fails the test with its words. */
async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  const r = reply.result;
  expect(r?.success, `${method}: ${r?.error ?? r?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return r?.changes ?? {};
}

/** A tool that may answer with an async job: wait for it and return its own changes. */
async function settled(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const started = await tool(page, method, params);
  if (typeof started.jobId !== 'string') return started;
  for (let round = 0; round < 6; round++) {
    const job = await tool(page, 'wait_for_job', { jobId: started.jobId, timeoutSeconds: 25 });
    if (job.status === 'running' || job.status === 'queued') continue;
    expect(job.status, `${method} job: ${String(job.error ?? '')}`).toBe('completed');
    const result = job.result as Result | undefined;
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

/**
 * The tempo tool, then the document as the app reads it holds that tempo. Every call in this file has its own
 * arguments: `tools:execute` answers a repeat of the same tool and arguments within a few seconds with the first
 * call's answer and runs nothing (ipc-duplicate-prevention), so a tempo set a second time would not be written.
 */
async function setTempo(page: Page, bpm: number): Promise<void> {
  await tool(page, 'dsl_set_tempo', { bpm });
  await expect.poll(async () => (await project(page)).tempo, { message: `the document's tempo after dsl_set_tempo ${bpm}`, timeout: 15_000 }).toBe(bpm);
}

const PANEL = '@signalsandsorcery/synth-generator';

/** One call of the panel's host through the real IPC, in the document's active scene; a refusal fails the test. */
async function panel(page: Page, method: string, args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(async ([plugin, m, a]) => {
    const api = (window as unknown as Studio).electronAPI;
    const { project: p } = await api.projectBinding.getCurrentProject();
    return api.pluginHost.invoke(plugin, m, a, p.active_scene_id);
  }, [PANEL, method, args] as const);
  // Desktop answers a refusal as a value under this key; a method with nothing to say answers nothing.
  if (reply && typeof reply === 'object') expect(reply, `${method}: ${JSON.stringify(reply)}`).not.toHaveProperty('__sasPluginError');
  return reply;
}

/** The state the panel's freeze badge reads (`getTrackFreezeState`); a panel reads only the tracks it made. */
const freezeState = async (page: Page, trackId: string) => await panel(page, 'getTrackFreezeState', [trackId]) as FreezeState;

/** A track of `dsl_list_tracks` with its freeze mark. */
function isListed(v: unknown): v is FreezeState & { id: string } {
  return typeof v === 'object' && v !== null && 'id' in v && typeof v.id === 'string' && 'frozen' in v && typeof v.frozen === 'boolean' && 'stale' in v && typeof v.stale === 'boolean';
}
const mark = (s: FreezeState) => ({ frozen: s.frozen, stale: s.stale, staleReasons: s.staleReasons ?? [] });
const CURRENT = { frozen: true, stale: false, staleReasons: [] };
const STALE_TEMPO = { frozen: true, stale: true, staleReasons: ['tempo'] };

test.describe('A stale frozen stem in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('a tempo change marks the stem stale, undo and the old tempo clear the mark, and a freeze on demand renders it again', async ({ page }) => {
    const created = await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject());
    expect(created.success).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject,
    )).toMatchObject({ kind: 'core', projectId: created.projectId });

    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    const trackId = (await panel(page, 'createTrack', [{ name: 'Lead', role: 'keys' }]) as { id: string }).id;
    const other = (await panel(page, 'createTrack', [{ name: 'Pad', role: 'pads' }]) as { id: string }).id;
    expect(mark(await freezeState(page, trackId))).toEqual({ frozen: false, stale: false, staleReasons: [] });

    // Frozen: current, with a stem.
    const tempo = (await project(page)).tempo;
    const frozen = await settled(page, 'track_freeze', { track: trackId });
    expect(frozen).toMatchObject({ trackId, frozen: true, stale: false });
    const first = await freezeState(page, trackId);
    expect(mark(first)).toEqual(CURRENT);
    expect(first.freezeId).toMatch(/^core-[0-9a-f]{12}$/);

    // A change that does not invalidate it: a second track's name. Still current.
    await panel(page, 'setTrackName', [other, 'Pad two']);
    expect(mark(await freezeState(page, trackId))).toEqual(CURRENT);

    // The tempo changes: stale, and it says why. The other track, never frozen, is not marked.
    await setTempo(page, tempo + 7);
    await expect.poll(async () => mark(await freezeState(page, trackId))).toEqual(STALE_TEMPO);
    expect(mark(await freezeState(page, other))).toEqual({ frozen: false, stale: false, staleReasons: [] });
    // The track list every door answers carries the same mark, for a caller that did not make the track.
    const listed = (await tool(page, 'dsl_list_tracks')).tracks;
    const marks = new Map((Array.isArray(listed) ? listed : []).filter(isListed).map((t) => [t.id, mark(t)]));
    expect(marks.get(trackId)).toEqual(STALE_TEMPO);
    expect(marks.get(other)).toEqual({ frozen: false, stale: false, staleReasons: [] });
    // Marked, not thrown away: the same stem stays on the track until it is rendered again.
    expect((await freezeState(page, trackId)).freezeId).toBe(first.freezeId);

    // Undo puts back the tempo it was rendered at, and that clears the mark: nothing was re-rendered to get there.
    const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
    expect(undone, undone.error).toMatchObject({ ok: true });
    await expect.poll(async () => (await project(page)).tempo).toBe(tempo);
    await expect.poll(async () => mark(await freezeState(page, trackId))).toEqual(CURRENT);
    expect((await freezeState(page, trackId)).freezeId).toBe(first.freezeId);

    // Stale again, and the mark survives a close and reopen of the package (it is derived from the document).
    await setTempo(page, tempo + 11);
    await expect.poll(async () => mark(await freezeState(page, trackId))).toEqual(STALE_TEMPO);
    const pkg = (await project(page)).path;
    await tool(page, 'project_close');
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject ?? null)).toBeNull();
    await tool(page, 'project_open', { path: pkg });
    await expect.poll(async () => (await project(page)).path).toBe(pkg);
    await expect.poll(async () => mark(await freezeState(page, trackId))).toEqual(STALE_TEMPO);

    // Rendered again on demand, as the panel's freeze button does it (no force). Current at the new tempo.
    await panel(page, 'freezeTrack', [trackId]);
    const second = await freezeState(page, trackId);
    expect(mark(second)).toEqual(CURRENT);
    expect(second.freezeId, 'the stem was rendered again, at the other length').not.toBe(first.freezeId);
    // And a freeze of a current stem renders nothing: the same stem stays.
    await panel(page, 'freezeTrack', [trackId]);
    const third = await freezeState(page, trackId);
    expect(mark(third)).toEqual(CURRENT);
    expect(third.freezeId).toBe(second.freezeId);

    // Another tempo again: stale against the new render.
    await setTempo(page, tempo + 13);
    await expect.poll(async () => mark(await freezeState(page, trackId))).toEqual(STALE_TEMPO);

    // Unfrozen, it carries no mark.
    const thawed = await settled(page, 'track_unfreeze', { track: trackId });
    expect(thawed).toMatchObject({ trackId, frozen: false });
    expect(mark(await freezeState(page, trackId))).toEqual({ frozen: false, stale: false, staleReasons: [] });
  });
});
