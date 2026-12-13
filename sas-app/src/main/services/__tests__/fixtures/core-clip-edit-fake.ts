/**
 * S-637: the S-577 sample fake plus the core's audio-clip edit wire, as sas-engine-core `l2-package` c27293a9 answers it
 * (`crates/core/src/aclip.rs`, ADR 0006 amendment 2026-11-13):
 *   - `audio.import {filePath}` (A1) → `{success: true, source: "audio/<sha>.wav", rate, frames, channels}`, no intent;
 *     a missing file is "Audio file not found: <path>" (the add's words). The frames per file are settable.
 *   - `audioClip.setPlacement {clipId, startFrames?, offsetFrames?, lengthFrames?}` (A2) → ONE intent (a batch of
 *     `audioClip.remove` + `audioClip.insert` of the same uuid at its index) in the request's actor and group, and
 *     `{success, clipId, startFrames, offsetFrames, lengthFrames, changed}`; the same placement makes no intent.
 *   - `meta.patch` on an `audioClip` target (D23).
 * And an in-memory S6 panel-data port (what `track:<id>:<name>` keys hold, with the caller of every write).
 * Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CorePanelDataCaller, CorePanelDataPort, CorePanelDataScope } from '../../core-panel-data-port';
import { FAKE_CLIP_RATE, FakeSampleCore } from './core-sample-fake';

type Json = Record<string, unknown>;

export class FakeClipEditCore extends FakeSampleCore {
  /** Every audio.import, in order. */
  readonly imports: Json[] = [];
  /** Every audioClip.setPlacement, in order. */
  readonly placements: Json[] = [];
  /** The frames an imported file holds (default: 4 s at 44.1 kHz). */
  readonly framesOf = new Map<string, number>();
  /** Files the import cannot find. */
  readonly missing = new Set<string>();
  /** S-747: files whose first 16 bytes are the SQLite header (the core's DATABASE_FILE_REFUSED, S-743). */
  readonly databaseFiles = new Set<string>();
  private blobs = 0;
  private readonly blobOf = new Map<string, string>();

  private allClips(): Array<{ track: Json; clips: Json[] }> {
    const out: Array<{ track: Json; clips: Json[] }> = [];
    for (const d of this.project.decks as Array<{ scenes: Json[] }>) {
      for (const s of d.scenes) {
        for (const t of s.tracks as Json[]) {
          if (!Array.isArray(t.audioClips)) t.audioClips = [];
          out.push({ track: t, clips: t.audioClips as Json[] });
        }
      }
    }
    return out;
  }

  /** A clip by id with its track's clip list and index. */
  clip(id: string): { clips: Json[]; at: number; clip: Json } | null {
    for (const { clips } of this.allClips()) {
      const at = clips.findIndex((c) => c.id === id);
      const clip = clips[at];
      if (at >= 0 && clip) return { clips, at, clip };
    }
    return null;
  }

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'meta.patch' && (p.target as Json).kind === 'audioClip') {
      const id = String((p.target as Json).id);
      const c = this.clip(id);
      if (!c) return { ok: false, errorCode: 'NOT_FOUND', error: 'no audio clip', details: { kind: 'audioClip', value: id } };
      const meta = { ...((c.clip.meta as Json | undefined) ?? {}) };
      for (const [k, v] of Object.entries(p.set as Json)) meta[k] = v;
      for (const k of p.remove as string[]) delete meta[k];
      if (JSON.stringify(meta) === JSON.stringify(c.clip.meta ?? {})) return { ok: false, errorCode: 'UNCHANGED', error: 'unchanged' };
      c.clip.meta = meta;
      return { scope: [`audioClip:${id}:meta`], result: {} };
    }
    return super.apply(command, p);
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method === 'audio.import') {
      this.imports.push({ ...params });
      this.hosting.push({ method, params: { ...params } });
      const file = String(params.filePath ?? '');
      if (!file) return { ok: false, errorCode: 'INTERNAL_ERROR', error: 'filePath is required' };
      if (this.missing.has(file)) return { ok: false, errorCode: 'INTERNAL_ERROR', error: `Audio file not found: ${file}` };
      if (this.databaseFiles.has(file)) {
        return { ok: false, errorCode: 'DATABASE_FILE_REFUSED', error: `REFUSED: ${file} is a database file (SQLite), never imported as audio`, details: { path: file } };
      }
      let source = this.blobOf.get(file);
      if (!source) {
        this.blobs++;
        source = `audio/${String(this.blobs).padStart(63, '0')}f.wav`;
        this.blobOf.set(file, source);
      }
      return { ok: true, data: { success: true, source, rate: FAKE_CLIP_RATE, frames: this.framesOf.get(file) ?? 4 * FAKE_CLIP_RATE, channels: 2 } };
    }
    if (method === 'audioClip.setPlacement') {
      this.placements.push({ ...params });
      this.hosting.push({ method, params: { ...params } });
      const id = String(params.clipId ?? '');
      const c = this.clip(id);
      if (!c) return { ok: false, errorCode: 'NOT_FOUND', error: `no audioClip ${id}`, details: { kind: 'audioClip', value: id } };
      const placed = { ...c.clip };
      for (const k of ['startFrames', 'offsetFrames', 'lengthFrames']) if (typeof params[k] === 'number') placed[k] = params[k];
      const reply = (changed: boolean): BridgeResult<unknown> => ({
        ok: true,
        data: { success: true, clipId: id, startFrames: placed.startFrames, offsetFrames: placed.offsetFrames, lengthFrames: placed.lengthFrames, changed },
      });
      if (JSON.stringify(placed) === JSON.stringify(c.clip)) return reply(false);
      const trackId = this.allClips().find((x) => x.clips === c.clips)?.track.id;
      const r = await this.coreIntentSubmit({
        command: 'intent.batch',
        params: { intents: [{ command: 'audioClip.remove', params: { clipId: id } }, { command: 'audioClip.insert', params: { trackId, index: c.at, clip: placed } }] },
        actor: params.actor,
        ...(typeof params.group === 'string' ? { group: params.group } : {}),
        _via: method,
      });
      return r.ok ? reply(true) : r;
    }
    return super.coreHostingCall(method, params);
  }
}

/** An in-memory S6 port: values by `<pluginId>|<scope>|<key>`, every write with its caller. */
export class FakePanelDataPort implements CorePanelDataPort {
  readonly values = new Map<string, unknown>();
  readonly writes: Array<{ caller: CorePanelDataCaller; key: string; value: unknown }> = [];

  private k(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string): string {
    return `${caller.pluginId}|${scope.kind === 'scene' ? scope.sceneId : 'project'}|${key}`;
  }

  async get(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string): Promise<unknown> {
    return this.values.get(this.k(caller, scope, key)) ?? null;
  }

  async getAll(): Promise<Record<string, unknown>> {
    return {};
  }

  async set(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string, value: unknown): Promise<void> {
    this.writes.push({ caller: { ...caller }, key, value: JSON.parse(JSON.stringify(value)) as unknown });
    this.values.set(this.k(caller, scope, key), JSON.parse(JSON.stringify(value)) as unknown);
  }

  /** S-871 P3a: what `setAccepted` answers next (a rejection: the core did not apply the write); null: applied. */
  acceptedFailures: Error[] = [];
  readonly acceptedWrites: string[] = [];

  async setAccepted(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string, value: unknown): Promise<void> {
    this.acceptedWrites.push(key);
    const fail = this.acceptedFailures.shift();
    if (fail) throw fail;
    await this.set(caller, scope, key, value);
  }

  async delete(caller: CorePanelDataCaller, scope: CorePanelDataScope, key: string): Promise<void> {
    this.writes.push({ caller: { ...caller }, key, value: null });
    this.values.delete(this.k(caller, scope, key));
  }

  /** The value a track key holds for a panel (any scene). */
  trackValue(pluginId: string, trackId: string, name: string): unknown {
    for (const [k, v] of this.values) if (k.startsWith(`${pluginId}|`) && k.endsWith(`|track:${trackId}:${name}`)) return v;
    return null;
  }
}
