/**
 * S-577: the hosting fake core plus the core's audio-clip wire, as sas-engine-core `l2-package` c3ce0fb answers it
 * (`crates/core/src/aclip.rs`): `audio.addClip {trackId, filePath, position}` imports the file (here: a minted
 * `audio/<n>.wav` ref at 44.1 kHz, one second long) and runs ONE `audioClip.insert {trackId, index: len, clip}` as the
 * request's actor and group (S-499), answering `{success: true, clipId}`; an unknown track is C++'s "Track not
 * found: <id>". The native intents `audioClip.insert` and `audioClip.remove {clipId}` are served for the app's own
 * submits. Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { FakeHostingCore } from './core-hosting-fake';

type Json = Record<string, unknown>;

export const FAKE_CLIP_RATE = 44_100;

export class FakeSampleCore extends FakeHostingCore {
  /** Every audio.addClip, in order. */
  readonly adds: Json[] = [];
  /** The next audio.addClip answers this refusal instead (once). */
  failNextAdd: { errorCode?: string; error: string } | null = null;
  private clipsMinted = 0;
  private filesImported = 0;

  private trackJson(id: string): Json | null {
    return this.track(id)?.track ?? null;
  }

  private clipsOf(t: Json): Json[] {
    if (!Array.isArray(t.audioClips)) t.audioClips = [];
    return t.audioClips as Json[];
  }

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    switch (command) {
      case 'audioClip.insert': {
        const t = this.trackJson(String(p.trackId));
        if (!t) return { ok: false, errorCode: 'NOT_FOUND', error: 'no track', details: { kind: 'track', value: p.trackId } };
        const clips = this.clipsOf(t);
        const clip = { ...(p.clip as Json) };
        clips.splice(Math.min(Number(p.index), clips.length), 0, clip);
        return { scope: [`track:${String(t.id)}:audioClips`], result: { clipId: String(clip.id) } };
      }
      case 'audioClip.remove': {
        for (const d of this.project.decks as Array<{ scenes: Json[] }>) {
          for (const s of d.scenes) {
            for (const t of s.tracks as Json[]) {
              const clips = this.clipsOf(t);
              const at = clips.findIndex((c) => c.id === p.clipId);
              if (at >= 0) {
                clips.splice(at, 1);
                return { scope: [`track:${String(t.id)}:audioClips`], result: {} };
              }
            }
          }
        }
        return { ok: false, errorCode: 'NOT_FOUND', error: 'no audio clip', details: { kind: 'audioClip', value: p.clipId } };
      }
      default:
        return super.apply(command, p);
    }
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method !== 'audio.addClip') return super.coreHostingCall(method, params);
    this.adds.push({ ...params });
    this.hosting.push({ method, params: { ...params } });
    if (this.failNextAdd) {
      const f = this.failNextAdd;
      this.failNextAdd = null;
      return f.errorCode ? { ok: false, errorCode: f.errorCode, error: f.error } : { ok: false, error: f.error };
    }
    const trackId = String(params.trackId ?? '');
    const t = this.trackJson(trackId);
    if (!t) return { ok: false, errorCode: 'INTERNAL_ERROR', error: `Track not found: ${trackId}` };
    this.clipsMinted++;
    this.filesImported++;
    const clipId = `cccccccc-cccc-4ccc-8ccc-${String(this.clipsMinted).padStart(12, '0')}`;
    const position = typeof params.position === 'number' ? params.position : 0;
    const clip = {
      id: clipId,
      source: `audio/${String(this.filesImported).padStart(64, '0')}.wav`,
      rate: FAKE_CLIP_RATE,
      startFrames: Math.max(0, Math.floor(position * FAKE_CLIP_RATE + 0.5)),
      offsetFrames: 0,
      lengthFrames: FAKE_CLIP_RATE,
      gainDb: 0,
    };
    const r = await this.coreIntentSubmit({
      command: 'audioClip.insert',
      params: { trackId, index: this.clipsOf(t).length, clip },
      actor: params.actor,
      ...(typeof params.group === 'string' ? { group: params.group } : {}),
      _via: method,
    });
    return r.ok ? { ok: true, data: { success: true, clipId, sourceOffsetSamples: 0 } } : r;
  }
}
