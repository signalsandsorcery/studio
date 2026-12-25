/**
 * S-866 A3 (ADR 0010 S-866 amendment 8.3 "Freeze", sections 9-11): the renderer's side of store-backed recording on a
 * core project, under the store-recording lab switch only (store-recording-lab.ts; off, nothing here runs a tool or
 * asks anything).
 *
 * - runStoreTool: one registry tool over the existing `tools:execute` route.
 * - confirmFreezeOverRecordedClips: before a freeze (a track's toggle, a scene's, Freeze ALL) that would replace
 *   recorded clips, ask once in the app's own dialog (RecordedClipsFreezeConfirm). When the clips cannot be counted,
 *   it still asks (a freeze swap removes recorded clips: recordedClipsRemoved), and the user chooses.
 */
import { storeRecordingLabInRenderer } from '../components/RecordingPreviewNotice';

export interface StoreToolAnswer {
  ok: boolean;
  data: Record<string, unknown>;
  message: string;
  /** The refusal's code and `why` (storeBlocked, storeFull, ...), when it names them. */
  code?: string;
  why?: string;
  /** The same once more may help, and does no harm. */
  retryable?: true;
  notDispatched?: true;
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export async function runStoreTool(name: string, params: Record<string, unknown> = {}): Promise<StoreToolAnswer> {
  try {
    const env = rec(await window.electronAPI.tools.execute(name, params));
    const r = rec(env.result);
    if (env.success !== true || env.result === undefined) return { ok: false, data: {}, message: typeof env.error === 'string' ? env.error : 'The app did not answer' };
    const why = rec(r.details).why;
    const code = r.success === true ? undefined : r.error;
    const { category, retryable } = rec(r.remediation);
    // Only a matching structured pre-dispatch refusal can rule out deletion.
    const notDispatched = name === 'recording_audio_delete' && r.action === name && r.success === false &&
      typeof r.message === 'string' && typeof code === 'string' && (
        (category === 'approval_required' && code === 'APPROVAL_REQUIRED') ||
        (category === 'approval_denied' && !/^[A-Z][A-Z0-9_]+$/.test(code)) ||
        (category === undefined && code === 'RECORDING_PROJECT_CHANGED')
      );
    return {
      ok: r.success === true,
      ...(notDispatched ? { notDispatched: true as const } : {}),
      data: rec(r.changes),
      message: typeof r.message === 'string' ? r.message : '',
      ...(typeof code === 'string' ? { code } : {}),
      ...(typeof why === 'string' ? { why } : {}),
      ...(r.success !== true && retryable === true ? { retryable } : {}),
    };
  } catch (e) {
    return { ok: false, data: {}, message: e instanceof Error ? e.message : String(e) };
  }
}

export interface RecordingTrack {
  trackId: string;
  name: string;
  sceneId: string;
  sceneName: string;
  plugins: number;
  recordedClips: number;
}

/** `recording_tracks`' answer: the tracks, or null when it cannot be read (`legacy`: not a core project, so no store). */
async function readRecordingTracksAnswer(): Promise<{ tracks: RecordingTrack[] | null; legacy: boolean }> {
  const r = await runStoreTool('recording_tracks');
  const tracks = r.ok && Array.isArray(r.data.tracks) ? (r.data.tracks as RecordingTrack[]) : null;
  return { tracks, legacy: !r.ok && r.code === 'UNSUPPORTED_IN_LEGACY_PROJECT' };
}

/** The open project's tracks with their recorded clips (`recording_tracks`); null when it cannot be read. */
export async function readRecordingTracks(): Promise<RecordingTrack[] | null> {
  return (await readRecordingTracksAnswer()).tracks;
}

export function freezeWarningMessage(clips: number): string {
  return `Freezing replaces ${clips} recorded clip(s) with frozen audio, which sounds the same. The recordings are kept and can be added again or discarded.`;
}

export const FREEZE_UNCHECKED_MESSAGE =
  "Couldn't check for recorded clips: freezing may remove them. Any recordings it removes are kept and can be added again or discarded.";

// The one open question (RecordedClipsFreezeConfirm renders it).
type Ask = { message: string; resolve: (ok: boolean) => void };
let asking: Ask | null = null;
const listeners = new Set<() => void>();

export function subscribeFreezeConfirm(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function currentFreezeConfirm(): string | null {
  return asking?.message ?? null;
}

export function answerFreezeConfirm(ok: boolean): void {
  const a = asking;
  asking = null;
  listeners.forEach((fn) => fn());
  a?.resolve(ok);
}

function ask(message: string): Promise<boolean> {
  if (listeners.size === 0) return Promise.resolve(true); // no dialog mounted: nobody to ask, freeze as today
  if (asking) answerFreezeConfirm(false);
  return new Promise<boolean>((resolve) => {
    asking = { message, resolve };
    listeners.forEach((fn) => fn());
  });
}

/**
 * Whether a freeze of these tracks / scenes may go ahead: true at once when the switch is off, the project is not a
 * core project, or nothing it freezes holds a recorded clip; else the user's answer (also when the count failed). A scene freeze skips tracks with no plugins, so their clips stay.
 */
export async function confirmFreezeOverRecordedClips(scope: { trackIds?: readonly string[]; sceneIds?: readonly string[] }): Promise<boolean> {
  if (!storeRecordingLabInRenderer()) return true;
  const { tracks, legacy } = await readRecordingTracksAnswer();
  if (legacy) return true;
  if (!tracks) return ask(FREEZE_UNCHECKED_MESSAGE);
  const clips = tracks
    .filter((t) => scope.trackIds?.includes(t.trackId) || (t.plugins > 0 && scope.sceneIds?.includes(t.sceneId)))
    .reduce((n, t) => n + t.recordedClips, 0);
  return clips > 0 ? ask(freezeWarningMessage(clips)) : true;
}

/** Tests: forget the open question. */
export function resetStoreRecordingUiForTests(): void {
  asking = null;
  listeners.clear();
}
