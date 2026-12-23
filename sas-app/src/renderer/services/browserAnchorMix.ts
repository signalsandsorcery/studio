/**
 * Anchor Mix on Web, by Desktop's rules (shared/utils/anchor-mix-plan.ts): play one track at its neutral fader into
 * memory, read its peak, and move every fader of the scene by the one distance to the target. All faders move in one
 * Undo step, or none does.
 */
import type { AnchorMixPlan } from '../../shared/types/anchor-mix.types';
import {
  ANCHOR_MIX_TARGET_MAX_DB,
  ANCHOR_MIX_TARGET_MIN_DB,
} from '../../shared/types/anchor-mix.types';
import { clampDeltaToHeadroom, isFaderOff, trackFaderDb } from '../../shared/utils/anchor-mix-math';
import {
  buildMoves,
  kickCandidates,
  MAX_ANCHOR_CANDIDATE_RENDERS,
  SILENT_PEAK_DB,
  type AnchorMixTrackRow,
} from '../../shared/utils/anchor-mix-plan';
import { corePanGains, corePanIntent } from './browserCoreFader';
import type { BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from './browserProjectPersistence';

export interface AnchorMixRequest { targetPeakDb: number; anchorTrackId?: string }

export interface AnchorMixHost {
  project(): BrowserProjectState;
  tracks(sceneId: string): BrowserPluginTrack[];
  busDb(scene: BrowserSceneRecord, pluginId: string): number;
  render(track: BrowserPluginTrack, scene: BrowserSceneRecord): Promise<AudioBuffer>;
  /** Move these faders as one step. False when the project could not be saved, and then none moved. */
  move(sceneId: string, volumes: ReadonlyMap<string, number>): Promise<{ success: boolean; error?: string }>;
}

interface Measured { sceneId: string; anchorId: string; rawPeakDb: number; warnings: string[] }

const db = (value: number): string => `${value > 0 ? '+' : ''}${value.toFixed(1)} dB`;

const rowOf = (track: BrowserPluginTrack): AnchorMixTrackRow => ({
  id: track.id, display_name: track.name, engine_track_id: track.id, role: track.role || null,
  plugin_id: track.pluginId, volume: track.volume, kind: 'synth',
});

/** The peak of a neutral-fader render, with the track's pan, in dBFS. */
export function peakDbOf(audio: AudioBuffer, pan: number): number {
  const gains = corePanGains(1, corePanIntent(pan));
  let peak = 0;
  for (let c = 0; c < audio.numberOfChannels; c += 1) {
    const samples = audio.getChannelData(c);
    for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]) * gains[c]);
  }
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

export class BrowserAnchorMix {
  constructor(private readonly host: AnchorMixHost) {}

  async plan(request: AnchorMixRequest): Promise<{ success: boolean; plan?: AnchorMixPlan; error?: string }> {
    return this.answer(async () => ({ success: true, plan: this.planFor(await this.measure(request), request.targetPeakDb) }));
  }

  async apply(request: AnchorMixRequest): Promise<{ success: boolean; plan?: AnchorMixPlan; moved?: string[]; failed?: string[]; error?: string }> {
    return this.answer(async () => {
      // The faders are read again after the measurement, which does not depend on them.
      const plan = this.planFor(await this.measure(request), request.targetPeakDb);
      if (plan.tracks.length > 0) {
        const saved = await this.host.move(plan.sceneId, new Map(plan.tracks.map((t) => [t.trackDbId, t.toSlider])));
        if (!saved.success) throw new Error(saved.error ?? 'No fader was moved');
      }
      return { success: true, plan, moved: plan.tracks.map((t) => t.name), failed: [] };
    });
  }

  private async answer<T extends { success: boolean }>(run: () => Promise<T>): Promise<T | { success: false; error: string }> {
    try {
      return await run();
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private scene(): { scene: BrowserSceneRecord; id: string; tracks: BrowserPluginTrack[] } {
    const state = this.host.project();
    const id = state.activeSceneId;
    const scene = id ? state.scenes[id] : undefined;
    if (!id || !scene) throw new Error('Select a scene first');
    return { scene, id, tracks: this.host.tracks(id) };
  }

  private async measure({ targetPeakDb, anchorTrackId }: AnchorMixRequest): Promise<Measured> {
    if (typeof targetPeakDb !== 'number' || !(targetPeakDb >= ANCHOR_MIX_TARGET_MIN_DB && targetPeakDb <= ANCHOR_MIX_TARGET_MAX_DB)) {
      throw new Error(`The target must be between ${ANCHOR_MIX_TARGET_MIN_DB} and ${ANCHOR_MIX_TARGET_MAX_DB} dB`);
    }
    const { scene, id, tracks } = this.scene();
    if (tracks.length === 0) throw new Error('This scene has no tracks to anchor');
    const warnings: string[] = [];
    let ids = anchorTrackId ? [anchorTrackId] : kickCandidates(tracks.map(rowOf)).map((row) => row.id);
    if (ids.length === 0) throw new Error('No kick track in this scene to anchor to. Pick a track to use as the anchor instead.');
    if (ids.length > MAX_ANCHOR_CANDIDATE_RENDERS) {
      warnings.push(`${ids.length} kick tracks found: measured the first ${MAX_ANCHOR_CANDIDATE_RENDERS} and anchored to the loudest. Pick a track to override.`);
      ids = ids.slice(0, MAX_ANCHOR_CANDIDATE_RENDERS);
    }
    let best: { track: BrowserPluginTrack; raw: number; effective: number } | undefined;
    for (const trackId of ids) {
      const track = tracks.find((t) => t.id === trackId);
      if (!track) throw new Error('The anchor track is not in this scene');
      const raw = peakDbOf(await this.host.render(track, scene), track.pan);
      const effective = raw + trackFaderDb(track.volume) + this.host.busDb(scene, track.pluginId);
      if (!best || effective > best.effective) best = { track, raw, effective };
    }
    if (!best || best.raw <= SILENT_PEAK_DB) throw new Error(`'${best?.track.name}' is silent. Pick a track that makes sound.`);
    return { sceneId: id, anchorId: best.track.id, rawPeakDb: best.raw, warnings };
  }

  private planFor(measured: Measured, targetPeakDb: number): AnchorMixPlan {
    const { scene, id, tracks } = this.scene();
    const anchor = tracks.find((t) => t.id === measured.anchorId);
    if (id !== measured.sceneId || !anchor) throw new Error('The scene changed while it was measured. Try again.');
    const rows = tracks.map(rowOf);
    const faderDb = trackFaderDb(anchor.volume);
    const busDb = this.host.busDb(scene, anchor.pluginId);
    const effectivePeakDb = measured.rawPeakDb + faderDb + busDb;
    const requestedDeltaDb = targetPeakDb - effectivePeakDb;
    const warnings = [...measured.warnings];
    if (busDb !== 0) {
      warnings.push(`'${anchor.name}' runs through a panel bus at ${db(busDb)}, which is folded into the measurement. Anchor Mix does not move bus faders.`);
    }
    const { deltaDb, clamped } = clampDeltaToHeadroom(
      requestedDeltaDb, rows.filter((r) => !isFaderOff(r.volume)).map((r) => trackFaderDb(r.volume)));
    const { tracks: moves, skipped } = buildMoves(rows, deltaDb, new Set());
    return {
      sceneId: id,
      anchor: {
        trackDbId: anchor.id, engineTrackId: anchor.id, name: anchor.name, role: anchor.role || null,
        rawPeakDb: measured.rawPeakDb, faderDb, busDb, effectivePeakDb,
      },
      targetPeakDb, requestedDeltaDb, deltaDb,
      clamped: clamped ? { ...clamped, achievedAnchorPeakDb: effectivePeakDb + deltaDb } : null,
      tracks: moves, skipped, warnings,
      candidates: kickCandidates(rows).map((r) => ({ trackDbId: r.id, name: r.display_name, role: r.role })),
    };
  }
}
