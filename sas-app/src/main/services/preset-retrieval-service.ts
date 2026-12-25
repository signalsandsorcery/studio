/**
 * Semantic preset retrieval — the orchestrator between a track's text description
 * and the local patch index.
 *
 * Flow (all local except one small embed call):
 *   description ──gateway /v1/embed/text──▶ 512-d query vector (cached per text)
 *      └─▶ PatchIndexService.sampleForShuffle (softmax top-N, tried-set excluded,
 *          probe weights derived from the part's note profile — register,
 *          articulation, polyphony, density — falling back to register-only)
 *          └─▶ applyable the legacy engine <PLUGIN> state read from the LOCAL fxp
 *
 * Design rules (proposal + sas-patch-service/eval/FINDINGS.md):
 *  - NO categorical filtering — open retrieval; register/probe weighting only.
 *  - Shuffle never reverts to random while a description exists; it walks the
 *    semantic top-N without replacement (pickTopKWeighted idiom).
 *  - EVERY failure mode returns null so callers fall back to the legacy
 *    random-within-category path. This service must never break preset shuffle.
 *
 * Feature flag: DEFAULT ON — SAS_SEMANTIC_PATCHES=0 is the kill switch
 * (perBeatChordPromptEnabled precedent). With no index pack installed the
 * semantic path no-ops cheaply and the legacy random pick serves as before.
 */

import type { EmbedTextResponse } from '../../shared/types/gateway-client.types';
import type { EnginePresetInfo } from '../../music-engine/services/engine-preset-service';
import type { PatchIndexService, RankedPatch } from './patch-index-service';

export function semanticPatchesEnabled(): boolean {
  return process.env.SAS_SEMANTIC_PATCHES !== '0'; // default ON; '0' disables
}

export function midiAwareTimbreEnabled(): boolean {
  return process.env.SAS_MIDI_AWARE_TIMBRE !== '0'; // default ON; '0' → pitch-only weighting
}

/**
 * Continuous register guardrail: bias the observation rerank toward the probes
 * that match how the part actually plays. Mirrors the probe suite in
 * sas-patch-service/sps/probes.py (bass riff ~C1, sustain C2, phrase C3–C5,
 * chord pad C3). Wide/unknown ranges get no bias — open retrieval.
 */
export function probeWeightsForPitches(
  pitches: readonly number[],
): Record<string, number> | undefined {
  if (pitches.length === 0) {
    return undefined;
  }
  const lo = Math.min(...pitches);
  const hi = Math.max(...pitches);
  if (hi <= LOW_REGISTER_MAX_PITCH) {
    // low part — judge by how the patch speaks down there
    return { 'bass-riff-v1': 1, 'low-sustain-v1': 1, 'mid-phrase-v1': 0.4, 'pad-chord-v1': 0.4 };
  }
  if (lo >= MID_REGISTER_MIN_PITCH) {
    // mid/high part
    return { 'bass-riff-v1': 0.4, 'low-sustain-v1': 0.4, 'mid-phrase-v1': 1, 'pad-chord-v1': 1 };
  }
  return undefined;
}

// ---- MIDI-aware probe weighting ---------------------------------------------
//
// The pack's per-patch observation vectors were rendered through BEHAVIORAL
// probes (register × articulation × polyphony). The part's own notes tell us
// which of those behaviors the patch will actually be asked to perform, so the
// note profile picks the probe family the rerank should trust. Thresholds are
// exported for tuning (EntityResolver precedent); the contract is
// conservative-first — anything short of confident evidence returns undefined
// and the register-only pitch bias applies, i.e. exactly the pre-existing
// behavior. A confidently WRONG weighting hurts (probes are half the score),
// so ambiguity must never guess.

/** Register buckets shared with probeWeightsForPitches (E3 / G3 split). */
export const LOW_REGISTER_MAX_PITCH = 52;
export const MID_REGISTER_MIN_PITCH = 55;
/** ≥3 simultaneous voices ⇒ chordal (2 can be legato slop or an octave dyad). */
export const CHORDAL_MIN_VOICES = 3;
/** Median gate ≤ this (in beats) ⇒ staccato part (16th at full gate = 0.25). */
export const STACCATO_MAX_GATE_BEATS = 0.3;
/** Median gate ≥ this ⇒ sustained part. */
export const SUSTAINED_MIN_GATE_BEATS = 1.0;
/** Distinct onsets per 4/4 bar ≥ this ⇒ riff-like density. */
export const RIFF_MIN_ONSETS_PER_BAR = 4;
/** Gateway `/v1/embed/text` caps `texts` at 16 per request (app/routes/embed.py). */
export const EMBED_BATCH_MAX = 16;

/** Normalized note shape for timbre profiling. Both sources are already
 * beat-denominated: engine `getTrackMidiNotes` (startBeat/durationBeats) and
 * `tracks.midi_data` JSON (startTime/duration, in beats per LoopProject). */
export interface TimbreNote {
  pitch: number;
  startBeat: number;
  durationBeats: number;
}

export interface NoteProfile {
  loPitch: number;
  hiPitch: number;
  /** Max simultaneous voices (legato adjacency does not count as overlap). */
  maxPolyphony: number;
  medianGateBeats: number;
  /** Distinct onset positions per 4/4 bar (a chord stab counts once). */
  onsetsPerBar: number;
}

export function computeNoteProfile(notes: readonly TimbreNote[]): NoteProfile | null {
  const valid = notes.filter(
    (n) =>
      Number.isFinite(n.pitch) &&
      Number.isFinite(n.startBeat) &&
      Number.isFinite(n.durationBeats) &&
      n.durationBeats > 0,
  );
  if (valid.length === 0) {
    return null;
  }

  let loPitch = Infinity;
  let hiPitch = -Infinity;
  let spanStart = Infinity;
  let spanEnd = -Infinity;
  const onsets = new Set<number>();
  const events: Array<{ time: number; delta: 1 | -1 }> = [];
  const gates: number[] = [];

  for (const n of valid) {
    loPitch = Math.min(loPitch, n.pitch);
    hiPitch = Math.max(hiPitch, n.pitch);
    spanStart = Math.min(spanStart, n.startBeat);
    spanEnd = Math.max(spanEnd, n.startBeat + n.durationBeats);
    onsets.add(Math.round(n.startBeat * 1000));
    gates.push(n.durationBeats);
    events.push({ time: n.startBeat, delta: 1 });
    events.push({ time: n.startBeat + n.durationBeats, delta: -1 });
  }

  // Sweep for max simultaneous voices; at equal times, note-offs land before
  // note-ons so back-to-back legato notes don't read as polyphony.
  events.sort((a, b) => a.time - b.time || a.delta - b.delta);
  let active = 0;
  let maxPolyphony = 0;
  for (const ev of events) {
    active += ev.delta;
    maxPolyphony = Math.max(maxPolyphony, active);
  }

  gates.sort((a, b) => a - b);
  const mid = Math.floor(gates.length / 2);
  const medianGateBeats =
    gates.length % 2 === 1 ? gates[mid] : (gates[mid - 1] + gates[mid]) / 2;

  const bars = Math.max(1, (spanEnd - spanStart) / 4); // 4/4 assumption
  const onsetsPerBar = onsets.size / bars;

  return { loPitch, hiPitch, maxPolyphony, medianGateBeats, onsetsPerBar };
}

/**
 * Map a note profile onto the probe suite. Returns a FULL 5-probe weight map
 * (missing keys default to 1 in PatchIndexService.rank, so partial maps can't
 * suppress) or undefined when the evidence is ambiguous.
 */
export function probeWeightsForNoteProfile(
  profile: NoteProfile,
): Record<string, number> | undefined {
  const low = profile.hiPitch <= LOW_REGISTER_MAX_PITCH;
  const mid = profile.loPitch >= MID_REGISTER_MIN_PITCH;
  const chordal = profile.maxPolyphony >= CHORDAL_MIN_VOICES;
  const mono = profile.maxPolyphony === 1;
  const staccato = profile.medianGateBeats <= STACCATO_MAX_GATE_BEATS;
  const sustained = profile.medianGateBeats >= SUSTAINED_MIN_GATE_BEATS;
  const riffy = profile.onsetsPerBar >= RIFF_MIN_ONSETS_PER_BAR;

  if (staccato) {
    // Transient character dominates (GATE-2 loss families live here).
    return {
      'bass-riff-v1': low ? 0.7 : 0.3,
      'low-sustain-v1': 0.3,
      'mid-phrase-v1': mid ? 0.7 : 0.4,
      'pad-chord-v1': chordal ? 0.7 : 0.3,
      'staccato-v1': 1,
    };
  }
  if (chordal && sustained) {
    return {
      'bass-riff-v1': 0.3,
      'low-sustain-v1': low ? 0.7 : 0.4,
      'mid-phrase-v1': mid ? 0.7 : 0.4,
      'pad-chord-v1': 1,
      'staccato-v1': 0.3,
    };
  }
  if (mono && low) {
    if (sustained) {
      return {
        'bass-riff-v1': 0.7,
        'low-sustain-v1': 1,
        'mid-phrase-v1': 0.4,
        'pad-chord-v1': 0.4,
        'staccato-v1': 0.3,
      };
    }
    if (riffy) {
      return {
        'bass-riff-v1': 1,
        'low-sustain-v1': 0.7,
        'mid-phrase-v1': 0.4,
        'pad-chord-v1': 0.3,
        'staccato-v1': 0.5,
      };
    }
    return undefined; // sparse low mono with medium gates — register bias only
  }
  if (mono && mid) {
    // The mid-phrase probe IS a medium-gate mono phrase; sustained just
    // suppresses the transient probe harder.
    return {
      'bass-riff-v1': 0.3,
      'low-sustain-v1': 0.4,
      'mid-phrase-v1': 1,
      'pad-chord-v1': sustained ? 0.6 : 0.4,
      'staccato-v1': sustained ? 0.3 : 0.5,
    };
  }
  return undefined; // dyads, wide-register parts, mixed evidence — no bias
}

/**
 * The single weighting entry point: note-profile weights when the flag is on
 * and the part yields confident evidence, otherwise the register-only pitch
 * bias (the exact pre-MIDI-aware behavior — also what SAS_MIDI_AWARE_TIMBRE=0
 * pins for A/B).
 */
export function resolveProbeWeights(
  pitches: readonly number[],
  notes?: readonly TimbreNote[],
): Record<string, number> | undefined {
  if (midiAwareTimbreEnabled() && notes && notes.length > 0) {
    const profile = computeNoteProfile(notes);
    const weights = profile ? probeWeightsForNoteProfile(profile) : undefined;
    if (weights) {
      return weights;
    }
  }
  return probeWeightsForPitches(pitches);
}

export interface SemanticPresetRequest {
  /** Stable key for tried-set bookkeeping (projectId:engineTrackId). */
  trackKey: string;
  /** The user's sound description (tracks.prompt). Empty → no semantic pick. */
  description: string;
  /** MIDI pitches of the part, for register probe-weighting. */
  pitches: readonly number[];
  /** Full timed notes of the part (beats). When present (and the
   * SAS_MIDI_AWARE_TIMBRE flag is on), articulation/polyphony/density
   * probe-weighting applies; absent → register-only pitch bias as before. */
  notes?: readonly TimbreNote[];
  /** Preset names already tried/rejected by the caller (legacy exclude contract). */
  excludeNames: readonly string[];
}

export type SemanticPreset = EnginePresetInfo & { patchId: string };

interface Deps {
  embed: (texts: string[]) => Promise<EmbedTextResponse>;
  /** Whether the embed hop has an account to ask with. */
  signedIn: () => Promise<boolean>;
  getIndex: () => PatchIndexService;
}

/**
 * Circuit-breaker cooldowns for the embed hop, escalating per consecutive
 * failure: 30s → 60s → 120s → 240s, then held at 300s.
 *
 * The embed is the ONLY network hop on the semantic path, and when the
 * gateway can't serve it does not fail fast — it burns the FULL
 * `AbortSignal.timeout` budget in `gateway-client.embedText` (4s as of
 * writing). Without a breaker every shuffle press re-pays that in full
 * before falling back to the legacy random pick, because the positive
 * `queryVecCache` only ever records SUCCESSES. Measured on a live session
 * 2026-08-09: two consecutive bass shuffles at 4707ms and 6825ms, each with
 * ~4s of dead wait, against a ~70ms actual `plugin.setState`.
 *
 * Escalating rather than fixed because the two failure shapes want different
 * things: a blip wants a quick retry, a long offline stretch wants us to stop
 * asking. Capped so a recovered gateway is picked up within ~5 minutes even
 * if nothing else resets the breaker.
 */
const EMBED_BREAKER_COOLDOWNS_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const;

export class PresetRetrievalService {
  private readonly deps: Deps;
  /** description → query vector (embeds once; shuffle presses are then offline). */
  private readonly queryVecCache = new Map<string, Float32Array>();
  /** trackKey → (served preset name → patch id) so legacy name-based exclude
   * lists translate into index ids. */
  private readonly servedByTrack = new Map<string, Map<string, string>>();
  private warnedModelMismatch = false;
  /** Consecutive embed failures; indexes {@link EMBED_BREAKER_COOLDOWNS_MS}. */
  private embedFailures = 0;
  /** Epoch ms before which the embed hop is skipped outright. 0 = closed. */
  private embedBreakerOpenUntil = 0;

  constructor(deps?: Partial<Deps>) {
    this.deps = {
      embed: deps?.embed ?? (async (texts: string[]): Promise<EmbedTextResponse> => {
        const { embedText } = await import('./gateway-client');
        return embedText(texts);
      }),
      signedIn: deps?.signedIn ?? (async (): Promise<boolean> => {
        if (deps?.embed) return true;
        const { getValidAuthToken } = await import('../auth/clerk-oauth');
        return Boolean(await getValidAuthToken());
      }),
      getIndex: deps?.getIndex ?? ((): PatchIndexService => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { getPatchIndexService } = require('./patch-index-service') as
          typeof import('./patch-index-service');
        return getPatchIndexService();
      }),
    };
  }

  /**
   * Best semantic preset for the description that hasn't been tried yet, or null
   * when the semantic path can't serve (no pack, offline, no description, pool
   * exhausted, …) — callers then use the legacy random path.
   */
  async getSemanticPreset(request: SemanticPresetRequest): Promise<SemanticPreset | null> {
    const description = request.description.trim();
    if (!description) {
      return null;
    }
    try {
      // Before the index: its first load reads every installed Surge XT patch (some 3,000 files, seconds).
      if (!this.queryVecCache.has(description) && !(await this.canAsk())) {
        return null;
      }
      const index = this.deps.getIndex();
      await index.initialize();
      const status = index.getStatus();
      if (!status.packLoaded || status.availablePatchCount === 0) {
        return null;
      }

      const queryVec = await this.getQueryVector(description, status.model);
      if (!queryVec) {
        return null;
      }

      const served = this.servedByTrack.get(request.trackKey) ?? new Map<string, string>();
      const excludeIds = new Set<string>();
      for (const name of request.excludeNames) {
        const id = served.get(name);
        if (id) {
          excludeIds.add(id);
        }
      }

      const pick: RankedPatch | null = index.sampleForShuffle(queryVec, {
        excludeIds,
        probeWeights: resolveProbeWeights(request.pitches, request.notes),
      });
      if (!pick) {
        return null;
      }
      const state = await index.getPatchState(pick.row);
      if (!state) {
        return null;
      }

      served.set(pick.row.name, pick.row.id);
      this.servedByTrack.set(request.trackKey, served);
      return {
        name: pick.row.name,
        category: pick.row.category,
        state,
        patchId: pick.row.id,
      };
    } catch (err: unknown) {
      // Semantic retrieval is best-effort by contract; never surface failures.
      console.warn(
        '[PresetRetrieval] semantic path unavailable, falling back:',
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  /**
   * Embed several descriptions in ONE gateway round-trip and seed the cache.
   *
   * Multi-voice panels shuffle a preset per voice, and the ensemble plugin
   * gives each voice its OWN description (`"<prompt> — <voice label>"`) so the
   * retrieval is register-appropriate. Distinct text means distinct cache
   * keys, so the per-voice `getSemanticPreset` calls — which are already
   * serialized behind the per-plugin lock — each paid a separate network
   * embed. `/v1/embed/text` accepts up to 16 texts per call, so one call
   * covers any legal voice count.
   *
   * Best-effort by contract: a failure here leaves the cache empty and each
   * voice falls back to its own embed (or to the legacy random pick),
   * exactly as before. Never throws.
   */
  async prewarmQueryVectors(descriptions: readonly string[]): Promise<void> {
    const pending = Array.from(
      new Set(
        descriptions
          .map((d) => d.trim())
          .filter((d) => d.length > 0 && !this.queryVecCache.has(d)),
      ),
    );
    if (pending.length < 2) {
      // Nothing to batch — a single miss costs the same either way.
      return;
    }
    if (this.embedBreakerOpen()) {
      return; // gateway is known-unreachable — don't pay the timeout to confirm
    }
    try {
      const index = this.deps.getIndex();
      await index.initialize();
      const status = index.getStatus();
      if (!status.packLoaded || status.availablePatchCount === 0) {
        return; // semantic path can't serve anyway — don't spend the call
      }
      const indexModel = status.model;
      // A batch failure deliberately does NOT trip the breaker: the batch has
      // its own failure modes (payload size, partial index) that a single-text
      // embed can still survive, and the established contract is that each
      // voice may then embed for itself. If the gateway really is down, the
      // FIRST of those per-voice embeds trips the breaker and the rest skip —
      // so an outage costs one extra timeout, not one per voice.
      const response = await this.deps.embed(pending.slice(0, EMBED_BATCH_MAX));
      this.resetEmbedBreaker();
      if (indexModel && !response.model.startsWith(indexModel.split('+')[0])) {
        return; // model mismatch — getQueryVector warns on the real path
      }
      response.vectors.forEach((vector, i) => {
        const description = pending[i];
        if (description) {
          this.queryVecCache.set(description, new Float32Array(vector));
        }
      });
    } catch {
      /* best-effort — per-voice embeds still work */
    }
  }

  /**
   * True while the embed breaker is open — callers must skip the network hop
   * and take the legacy random path. Structural (consecutive-failure count),
   * never a match on the error text.
   */
  private embedBreakerOpen(): boolean {
    return Date.now() < this.embedBreakerOpenUntil;
  }

  /** Record an embed failure and extend the cooldown. */
  private tripEmbedBreaker(): void {
    const cooldown =
      EMBED_BREAKER_COOLDOWNS_MS[
        Math.min(this.embedFailures, EMBED_BREAKER_COOLDOWNS_MS.length - 1)
      ];
    this.embedFailures += 1;
    this.embedBreakerOpenUntil = Date.now() + cooldown;
  }

  /** A served embed means the gateway is back — resume normal operation. */
  private resetEmbedBreaker(): void {
    this.embedFailures = 0;
    this.embedBreakerOpenUntil = 0;
  }

  /** True when a description that is not known yet could be asked for now. */
  private async canAsk(): Promise<boolean> {
    return !this.embedBreakerOpen() && (await this.deps.signedIn());
  }

  /**
   * Loads the index ahead of its first use, when it can be used at all: the first choice of a sound then does not
   * wait for it. Best effort: a missing pack or a failed read is met again, and handled, by the choice itself.
   */
  async warm(): Promise<void> {
    try {
      if (await this.canAsk()) await this.deps.getIndex().initialize();
    } catch {
      /* getSemanticPreset says it */
    }
  }

  private async getQueryVector(
    description: string,
    indexModel: string | null,
  ): Promise<Float32Array | null> {
    const cached = this.queryVecCache.get(description);
    if (cached) {
      return cached;
    }
    if (this.embedBreakerOpen()) {
      // Skip the hop entirely: it would only burn its full timeout budget
      // again before the caller fell back to the random pick anyway.
      return null;
    }
    let response: EmbedTextResponse;
    try {
      response = await this.deps.embed([description]);
    } catch (err: unknown) {
      this.tripEmbedBreaker();
      throw err; // getSemanticPreset's catch owns the one-line warn
    }
    this.resetEmbedBreaker();
    if (indexModel && !response.model.startsWith(indexModel.split('+')[0])) {
      // Vectors from different models are not comparable — refuse quietly.
      if (!this.warnedModelMismatch) {
        this.warnedModelMismatch = true;
        console.warn(
          `[PresetRetrieval] embed model "${response.model}" does not match index pack model "${indexModel}" — semantic retrieval disabled`,
        );
      }
      return null;
    }
    const vec = new Float32Array(response.vectors[0]);
    this.queryVecCache.set(description, vec);
    return vec;
  }
}

// ---- singleton -------------------------------------------------------------

let instance: PresetRetrievalService | null = null;

export function getPresetRetrievalService(): PresetRetrievalService {
  if (!instance) {
    instance = new PresetRetrievalService();
  }
  return instance;
}

export function resetPresetRetrievalServiceForTests(): void {
  instance = null;
}
