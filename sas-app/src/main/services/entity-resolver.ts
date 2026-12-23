/**
 * A track is looked up in this order (ruled, D-1013):
 *   1. its id;
 *   2. its exact name, with case and outer spaces ignored;
 *   3. everything else: words, roles, states, plugin families and near spellings, scored as below.
 * A selector that is one track's whole name never reaches step 3, so 'Synth Lead' is found beside
 * 'Synth Lead 2', and a track named 'Muted' or 'Solo' is found by that name. Two tracks with the
 * same name are ambiguous, between those two.
 *
 * Entity Resolver — Phase 8 of the CLI/PI-Agent coverage plan.
 *
 * Pure-function module. Takes a free-text selector and a list of
 * candidates (tracks / scenes / transitions), returns either a confident
 * single match, a clarification-worthy set of candidates, or
 * not-found.
 *
 * Why this exists: today `findTrackBySelector` runs `tracks.find(t =>
 * t.name.includes(selector))` and silently picks the first match. When
 * the user says "the synth lead" and two synth tracks exist, the wrong
 * reverb lands on the wrong track. The resolver fixes that by detecting
 * ambiguity and returning a `clarification` envelope (see Phase 0.3).
 *
 * Scoring is a weighted sum across several dimensions:
 *
 *   exact id          → 1.0   (short-circuits)
 *   exact name (ci)   → 0.9
 *   word-boundary     → 0.7
 *   substring         → 0.5
 *   edit-distance     → up to 0.3 (1 - dist/len, scaled)
 *   role match        → 0.6   (when selector includes a role token)
 *   plugin match      → 0.4   (when selector mentions a plugin family)
 *   state match       → 0.3   (loud/muted/soloed)
 *
 * Auto-pick rule (`status: 'resolved'`):
 *   top.score >= AUTO_PICK_MIN_SCORE  AND
 *   top.score - runner.score >= AUTO_PICK_MIN_GAP
 *
 * Anything else is `'ambiguous'` (returning every candidate with
 * `score >= AMBIGUOUS_FLOOR`) or `'not_found'` if no candidate clears
 * the floor.
 */

import { tokenize, tokenizeLabel, type SelectorTokens, type StateHint } from './entity-resolver-tokens';
import type { SampleCategory } from '../../shared/types/sample-library.types';

// ---------------------------------------------------------------------------
// Tunable thresholds — exported so Errantry friction baselines can drive
// adjustments without code changes elsewhere.
// ---------------------------------------------------------------------------

export const AUTO_PICK_MIN_SCORE = 0.85;
export const AUTO_PICK_MIN_GAP = 0.2;
export const AMBIGUOUS_FLOOR = 0.4;

// Float-comparison tolerance. Weighted sums hit IEEE-754 rounding (e.g.
// 1.0 - 0.8 === 0.19999...), so threshold checks need a small slack to
// behave as the weights suggest on paper.
const SCORE_EPSILON = 1e-9;

const W_EXACT_ID = 1.0;
const W_EXACT_NAME = 0.9;
const W_WORD_BOUNDARY = 0.7;
const W_SUBSTRING = 0.5;
const W_FUZZY_MAX = 0.5;
const W_ROLE = 0.6;
const W_PLUGIN = 0.4;
const W_STATE = 0.3;
void W_EXACT_ID;

// FX-instance dimensions.
const W_FX_FAMILY = 0.7; // "reverb" matches a TAL-Reverb-4 candidate
const W_POSITION = 0.6;  // "the second reverb" within the family-filtered set

// Sample dimensions. Filename weight is intentionally lower than the
// track / scene resolvers' W_EXACT_NAME because sample filenames are
// long and noisy — the category + tag signal carries the rest.
const W_FILENAME = 0.45;
const W_CATEGORY = 0.6;
const W_TAG = 0.5;
const W_BPM_FIT = 0.2;
const W_KEY_FIT = 0.2;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ResolveQuery {
  selector: string;
  /**
   * Optional explicit hints. When set, these override anything the
   * tokenizer might infer from the selector — useful for callers that
   * already know the role/plugin filter (e.g. UI calls passing
   * `{ selector: 'bass', hints: { role: 'bass' } }` to skip tokenization).
   */
  hints?: {
    role?: string;
    pluginHint?: string;
    state?: StateHint;
    /** Override the tokenizer's position hint (FX-instance resolver). */
    position?: number;
    /** Override the tokenizer's category hint (sample resolver). */
    category?: SampleCategory;
  };
}

export interface CandidateScore<T> {
  candidate: T;
  score: number;
  matchedOn: string[];
}

export type ResolveStatus = 'resolved' | 'ambiguous' | 'not_found';

export interface ResolveResult<T> {
  status: ResolveStatus;
  /** Populated when status==='resolved'. */
  match?: T;
  /** Populated when status==='ambiguous'. Top candidates only (>= AMBIGUOUS_FLOOR). */
  candidates?: CandidateScore<T>[];
  /** Cleaned selector after tokenization (helpful for renderers). */
  cleanedSelector: string;
  /** What the tokenizer extracted (role/plugin/state). */
  tokens: SelectorTokens;
}

// ---------------------------------------------------------------------------
// Candidate shapes the resolver consumes
// ---------------------------------------------------------------------------

export interface TrackCandidate {
  id: string;
  name: string;
  /** From the database `tracks.role` column. May be null/undefined. */
  role?: string | null;
  muted?: boolean;
  solo?: boolean;
  volume?: number;
  /** Optional updated_at timestamp (ms). Drives the `state: 'recent'` ranking. */
  updatedAt?: number;
}

export interface SceneCandidate {
  id: string;
  name: string;
  /**
   * Optional user-facing display name from `loop_sections.display_name`.
   * The engine stores scenes by DB UUID (see scene-service.ts:
   * `engine.getOrCreateScene(dbScene.id)`), so `name` is typically a UUID
   * the user has never seen. When the caller can supply the DB display
   * name, the resolver scores against both dimensions and the user's
   * natural-language selector ("SmokeOld") can win against the UUID.
   */
  displayName?: string;
}

export interface TransitionCandidate {
  id: string;
  fromName?: string;
  toName?: string;
  fromSceneId: string;
  toSceneId: string;
}

export interface FxInstanceCandidate {
  /** Engine plugin ID (legacy project itemID). */
  id: string;
  /** Plugin's display name from the engine (e.g. "TAL-Reverb-4"). */
  name: string;
  /**
   * Canonical plugin-family token derived from `name` by
   * `getPluginFamily()` (e.g. "reverb", "delay", "equaliser"). Undefined
   * for plugins whose name doesn't match any known family fragment —
   * the resolver still scores them by name in that case.
   */
  family?: string;
  /**
   * Zero-based position in the track's plugin rack. Drives the
   * "second reverb on bass" selector path.
   */
  position: number;
  bypassed?: boolean;
}

/** An arrangement instance (a section on the timeline, S-082). */
export interface InstanceCandidate {
  /** The instance id. */
  id: string;
  /** Its label as shown ("Chorus 2") — the scene name when unlabelled. */
  label: string;
  /** The host scene's name. */
  sceneName?: string;
  /** 0-based timeline position. */
  index: number;
}

export interface SampleCandidate {
  id: string;
  filename: string;
  category?: SampleCategory | null;
  bpm?: number | null;
  keyTonic?: string | null;
  keyMode?: string | null;
  tags?: string[] | null;
}

// ---------------------------------------------------------------------------
// Track resolver
// ---------------------------------------------------------------------------

export function resolveTrack(
  query: ResolveQuery,
  tracks: ReadonlyArray<TrackCandidate>,
  pluginsByTrackId?: ReadonlyMap<string, ReadonlyArray<{ name?: string; id?: string }>>,
): ResolveResult<TrackCandidate> {
  const tokens = tokenize(query.selector);
  const role = (query.hints?.role ?? tokens.role)?.toLowerCase();
  const pluginHint = query.hints?.pluginHint ?? tokens.pluginHint;
  const state = query.hints?.state ?? tokens.state;

  // Engine-id short-circuit. Always check id match first regardless of
  // UUID shape — engine ids may be short synthetic strings (e.g. 't1' in
  // tests, '_42' from the legacy engine). When `tokens.looksLikeId` is true the
  // selector is UUID-shaped and the id check is the only meaningful
  // resolution path; when false, we still want id-match-wins so callers
  // can pass an explicit id and have it bypass scoring.
  const trimmed = query.selector.trim();
  const byId = trimmed ? tracks.find((t) => t.id === trimmed) : undefined;
  if (byId) {
    return {
      status: 'resolved',
      match: byId,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
  }
  // A track's own name, typed as it is (case and outer spaces aside), wins before any of its words is read as a
  // role, a state or filler. Tracks named "Solo", "Muted", "The", "T", "Track" or "My Track" could not be found:
  // the tokenizer consumed the whole name. Two tracks with that same name stay ambiguous, between those two.
  const wanted = trimmed.toLowerCase();
  const named = wanted ? tracks.filter((t) => (t.name ?? '').trim().toLowerCase() === wanted) : [];
  if (named.length > 0) {
    const exact: CandidateScore<TrackCandidate>[] = named.map((candidate) => ({ candidate, score: W_EXACT_NAME, matchedOn: ['exact-name'] }));
    const result: ResolveResult<TrackCandidate> = named.length === 1
      ? { status: 'resolved', match: named[0], cleanedSelector: tokens.cleanedName, tokens }
      : { status: 'ambiguous', candidates: exact, cleanedSelector: tokens.cleanedName, tokens };
    sampleTelemetry(result, exact, tokens);
    return result;
  }
  if (tokens.looksLikeId) {
    return { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
  }

  // Use cleanedName when present. When the tokenizer consumed the
  // entire selector, fall back to the role token (if any) so a query
  // like "BASS" still hits the exact-name path on a track called "Bass".
  // Don't fall back to the raw selector — that would re-pollute the
  // name match with state/plugin words ("the loudest" should NOT score
  // tracks called "loudest" higher than the actual loud track).
  const nameInput = tokens.cleanedName
    ? tokens.cleanedName
    : (role ?? '');
  const candidates: CandidateScore<TrackCandidate>[] = tracks.map((t) => {
    const matchedOn: string[] = [];
    let score = 0;

    // --- Name dimension (exact / boundary / substring / fuzzy) ---
    if (nameInput) {
      score += scoreName(t.name, nameInput, matchedOn);
    }
    if (!nameInput && (role || pluginHint || state)) {
      // Pure attribute query — no name input at all. Tiny base credit.
      score += 0.2;
      matchedOn.push('attribute-only');
    }

    // --- Role dimension ---
    if (role && t.role && t.role.toLowerCase() === role) {
      score += W_ROLE;
      matchedOn.push(`role:${role}`);
    }

    // --- Plugin dimension ---
    if (pluginHint) {
      const plugins = pluginsByTrackId?.get(t.id);
      if (plugins?.some((p) => matchPlugin(p, pluginHint))) {
        score += W_PLUGIN;
        matchedOn.push(`plugin:${pluginHint}`);
      }
    }

    return { candidate: t, score, matchedOn };
  });

  // --- State ranking ---
  if (state) {
    applyStateRanking(candidates, state, W_STATE);
  }

  return decide(candidates, tokens);
}

// ---------------------------------------------------------------------------
// Scene resolver — name-only matching today
// ---------------------------------------------------------------------------

export function resolveScene(
  query: ResolveQuery,
  scenes: ReadonlyArray<SceneCandidate>,
): ResolveResult<SceneCandidate> {
  const tokens = tokenize(query.selector);

  // Always try id-match first (any shape). See resolveTrack for the
  // rationale.
  const trimmed = query.selector.trim();
  const byId = trimmed ? scenes.find((s) => s.id === trimmed) : undefined;
  if (byId) {
    return {
      status: 'resolved',
      match: byId,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
  }
  if (tokens.looksLikeId) {
    return { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
  }

  // Scenes have only the name dimension. Fall back to raw selector when
  // the tokenizer happened to remove every word as a stop word (e.g. "the").
  // When `displayName` is present (DB-enriched candidates), score it too and
  // keep the higher score — engine name is usually a UUID, displayName is the
  // user-facing label. Either match should count.
  const nameInput = tokens.cleanedName || query.selector.trim();
  const candidates: CandidateScore<SceneCandidate>[] = scenes.map((s) => {
    const matchedOn: string[] = [];
    let score = 0;
    if (nameInput) {
      const nameScore = scoreName(s.name, nameInput, matchedOn);
      if (s.displayName && s.displayName !== s.name) {
        const dnMatched: string[] = [];
        const dnScore = scoreName(s.displayName, nameInput, dnMatched);
        if (dnScore > nameScore) {
          score = dnScore;
          // Replace matched dimensions with the displayName hits.
          matchedOn.length = 0;
          matchedOn.push(...dnMatched);
        } else {
          score = nameScore;
        }
      } else {
        score = nameScore;
      }
    }
    return { candidate: s, score, matchedOn };
  });

  return decide(candidates, tokens);
}

// ---------------------------------------------------------------------------
// Transition resolver — matches by id, by from→to pair, or by either name
// ---------------------------------------------------------------------------

export function resolveTransition(
  query: ResolveQuery,
  transitions: ReadonlyArray<TransitionCandidate>,
): ResolveResult<TransitionCandidate> {
  const tokens = tokenize(query.selector);

  // Always try id-match first (any shape). See resolveTrack for the
  // rationale.
  const trimmed = query.selector.trim();
  const byId = trimmed ? transitions.find((t) => t.id === trimmed) : undefined;
  if (byId) {
    return {
      status: 'resolved',
      match: byId,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
  }
  if (tokens.looksLikeId) {
    return { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
  }

  const nameInput = tokens.cleanedName || query.selector.trim();
  const candidates: CandidateScore<TransitionCandidate>[] = transitions.map((t) => {
    const matchedOn: string[] = [];
    let score = 0;
    if (nameInput) {
      // Synthesize "fromName to toName" so users can write "verse to drop".
      const label = `${t.fromName ?? ''} ${t.toName ?? ''}`.trim();
      const subjects = [t.fromName ?? '', t.toName ?? '', label].filter(
        (s) => s.length > 0,
      );
      let bestScore = 0;
      let bestMatched: string[] = [];
      for (const subject of subjects) {
        const localMatched: string[] = [];
        const s = scoreName(subject, nameInput, localMatched);
        if (s > bestScore) {
          bestScore = s;
          bestMatched = localMatched;
        }
      }
      score += bestScore;
      matchedOn.push(...bestMatched);
    }
    return { candidate: t, score, matchedOn };
  });

  return decide(candidates, tokens);
}

// ---------------------------------------------------------------------------
// FX-instance resolver — caller resolves the track first, then passes the
// track's plugin list as candidates.
// ---------------------------------------------------------------------------

export function resolveFxInstance(
  query: ResolveQuery,
  candidates: ReadonlyArray<FxInstanceCandidate>,
): ResolveResult<FxInstanceCandidate> {
  const tokens = tokenize(query.selector);
  const pluginHint = query.hints?.pluginHint ?? tokens.pluginHint;
  const state = query.hints?.state ?? tokens.state;
  const position = query.hints?.position ?? tokens.position;

  // Engine-id short-circuit. FX engine ids look numeric / synthetic;
  // accept any trimmed selector that exactly equals a candidate id.
  const trimmed = query.selector.trim();
  const byId = trimmed ? candidates.find((c) => c.id === trimmed) : undefined;
  if (byId) {
    return {
      status: 'resolved',
      match: byId,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
  }
  if (tokens.looksLikeId) {
    return { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
  }

  // Use cleanedName when present; fall back to pluginHint for queries
  // like "reverb" that the tokenizer fully consumes.
  const nameInput = tokens.cleanedName || pluginHint || '';

  const scored: CandidateScore<FxInstanceCandidate>[] = candidates.map((c) => {
    const matchedOn: string[] = [];
    let score = 0;

    if (nameInput) {
      score += scoreName(c.name, nameInput, matchedOn);
    }

    // Family dimension — primary signal for FX selectors. Worth more
    // than the generic plugin-on-track bonus on the track resolver,
    // because here the family IS the user's intent.
    if (pluginHint && c.family === pluginHint) {
      score += W_FX_FAMILY;
      matchedOn.push(`family:${pluginHint}`);
    } else if (pluginHint && c.family && c.family !== pluginHint) {
      // Mismatched family at the same selector layer is a strong
      // negative signal — "reverb" should not match a delay candidate.
      // Penalise lightly to avoid false-positives from name substring
      // hits.
      score -= 0.2;
    }

    // Pure attribute-only credit when the user gave no name but DID
    // give a family.
    if (!nameInput && pluginHint && c.family === pluginHint) {
      score += 0.2;
      matchedOn.push('attribute-only');
    }

    return { candidate: c, score, matchedOn };
  });

  // Position ranking. Only meaningful when paired with a family — a
  // bare "the second one" without a family is ambiguous (return all
  // candidates above floor).
  if (position !== undefined && pluginHint) {
    const familyMatches = scored.filter(
      (s) => s.candidate.family === pluginHint,
    );
    // 1-based: position=2 → familyMatches[1]; position=-1 → last.
    const idx = position === -1
      ? familyMatches.length - 1
      : position - 1;
    if (idx >= 0 && idx < familyMatches.length) {
      const winner = familyMatches[idx];
      winner.score += W_POSITION;
      winner.matchedOn.push(`position:${position}`);
    }
  }

  // FX-instance state ranking (bypassed / enabled).
  if (state === 'bypassed') {
    for (const c of scored) {
      if (c.candidate.bypassed === true) {
        c.score += W_STATE;
        c.matchedOn.push('state:bypassed');
      }
    }
  } else if (state === 'enabled') {
    for (const c of scored) {
      if (c.candidate.bypassed === false) {
        c.score += W_STATE;
        c.matchedOn.push('state:enabled');
      }
    }
  }

  return decide(scored, tokens);
}

// ---------------------------------------------------------------------------
// Arrangement-instance resolver (S-082) — by id, by label ("Chorus 2"), by
// host scene ("the verse"), with a position ("the second chorus", "the last
// verse") counted in timeline order among the name matches.
// ---------------------------------------------------------------------------

/** A host-scene match counts a little less than a label match. */
const W_INSTANCE_SCENE = 0.9;

/** "Chorus (2)" → "Chorus 2": an instance ordinal reads the same with or without its parentheses. */
function unparenthesize(text: string): string {
  return text.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function resolveInstance(
  query: ResolveQuery,
  candidates: ReadonlyArray<InstanceCandidate>,
): ResolveResult<InstanceCandidate> {
  const tokens = tokenize(query.selector);
  const label = tokenizeLabel(query.selector);
  const trimmed = query.selector.trim();
  const byId = trimmed ? candidates.find((c) => c.id === trimmed) : undefined;
  if (byId) return { status: 'resolved', match: byId, cleanedSelector: label.name, tokens };
  if (label.looksLikeId) return { status: 'not_found', cleanedSelector: label.name, tokens };

  let position = query.hints?.position ?? label.position;
  // "Chorus (2)" (the editor's label, S-108) and "Chorus 2" name the same instance.
  let name = unparenthesize(label.name);
  // A trailing ordinal no label spells exactly ("Verse 1" when the only verse
  // reads "Verse") counts like "the first verse": the Nth name match in order.
  const ordinal = /^(.*\D)\s+(\d+)$/.exec(name);
  if (ordinal && position === undefined && !candidates.some((c) => unparenthesize(c.label).toLowerCase() === name.toLowerCase())) {
    const n = Number(ordinal[2]);
    if (n >= 1) {
      position = n;
      name = ordinal[1].trim();
    }
  }
  const scored: CandidateScore<InstanceCandidate>[] = candidates.map((c) => {
    const matchedOn: string[] = [];
    let score = 0;
    if (name) {
      const byLabel = scoreName(unparenthesize(c.label), name, matchedOn);
      const sceneMatched: string[] = [];
      const byScene = c.sceneName ? W_INSTANCE_SCENE * scoreName(c.sceneName, name, sceneMatched) : 0;
      if (byScene > byLabel) {
        score = byScene;
        matchedOn.length = 0;
        matchedOn.push(...sceneMatched.map((m) => `scene:${m}`));
      } else {
        score = byLabel;
      }
    }
    return { candidate: c, score, matchedOn };
  });

  // "the second chorus": the Nth name match in timeline order ("the last" = -1).
  // A bare position ("the first one") counts over every instance.
  if (position !== undefined) {
    const pool = (name ? scored.filter((s) => s.score >= AMBIGUOUS_FLOOR) : scored).sort(
      (a, b) => a.candidate.index - b.candidate.index
    );
    const idx = position === -1 ? pool.length - 1 : position - 1;
    // "the second verse" with one verse: there is none — never the lone match instead.
    if (name && pool.length > 0 && (idx < 0 || idx >= pool.length)) {
      return { status: 'not_found', cleanedSelector: name, tokens };
    }
    if (idx >= 0 && idx < pool.length) {
      const winner = pool[idx];
      if (!name) winner.score = AMBIGUOUS_FLOOR;
      winner.score += W_POSITION;
      winner.matchedOn.push(`position:${position}`);
    }
  }

  return decide(scored, tokens);
}

// ---------------------------------------------------------------------------
// Sample resolver — caller passes the sample library, optionally with
// scene-context hints (target BPM, target key) to bias scoring toward
// samples that will fit the current scene.
// ---------------------------------------------------------------------------

export function resolveSample(
  query: ResolveQuery,
  candidates: ReadonlyArray<SampleCandidate>,
  hints?: { targetBpm?: number; targetKey?: string },
): ResolveResult<SampleCandidate> {
  const tokens = tokenize(query.selector);
  const category = query.hints?.category ?? tokens.category;

  // Engine-id / sample-id short-circuit.
  const trimmed = query.selector.trim();
  const byId = trimmed ? candidates.find((c) => c.id === trimmed) : undefined;
  if (byId) {
    return {
      status: 'resolved',
      match: byId,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
  }
  if (tokens.looksLikeId) {
    return { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
  }

  // Sample filenames are noisy ("LoFi-Kick-3-120bpm-Cmin.wav"). Score
  // them against the cleanedName at a slightly lower weight than the
  // track / scene resolvers — see W_FILENAME below. The category and
  // tag dimensions carry most of the weight.
  const nameInput = tokens.cleanedName;
  const cleanedTokens = nameInput ? nameInput.split(/\s+/u).filter(Boolean) : [];

  const scored: CandidateScore<SampleCandidate>[] = candidates.map((c) => {
    const matchedOn: string[] = [];
    let score = 0;
    let nameContribution = 0;

    if (nameInput) {
      // Strong matches (exact-name / word-boundary) are unambiguous — a
      // discrete word match in a filename is real signal. Weak matches
      // (substring / fuzzy) are noisier on long filenames, so we halve
      // them to prevent coincidental fragments from drowning out the
      // category/tag dimensions.
      const before = matchedOn.length;
      const baseScore = scoreName(c.filename, nameInput, matchedOn);
      const tier = matchedOn[before];
      const isStrong = tier === 'exact-name' || tier === 'word-boundary';
      nameContribution = isStrong ? baseScore : baseScore * (W_FILENAME / W_EXACT_NAME);
      score += nameContribution;
    }

    if (category && c.category === category) {
      score += W_CATEGORY;
      matchedOn.push(`category:${category}`);
    }

    if (cleanedTokens.length > 0 && c.tags && c.tags.length > 0) {
      const lowerTags = new Set(c.tags.map((t) => t.toLowerCase()));
      const tagHits = cleanedTokens.filter((t) => lowerTags.has(t));
      if (tagHits.length > 0) {
        score += W_TAG;
        matchedOn.push(`tag:${tagHits.join(',')}`);
      }
    }

    if (hints?.targetBpm != null && c.bpm != null) {
      if (Math.abs(c.bpm - hints.targetBpm) <= 2) {
        score += W_BPM_FIT;
        matchedOn.push('bpm-fit');
      }
    }

    if (hints?.targetKey && c.keyTonic) {
      // Key compatibility: tonic match is enough (mode is often missing).
      const target = hints.targetKey.toLowerCase();
      if (c.keyTonic.toLowerCase() === target) {
        score += W_KEY_FIT;
        matchedOn.push('key-fit');
      }
    }

    // Attribute-only credit — fires when the name dimension contributed
    // nothing (either no name was supplied, or the name didn't match the
    // filename) AND a category hint matched. Without this, a query like
    // "piano" against a sample called "p.wav" would only get the category
    // bonus and never clear AUTO_PICK_MIN_SCORE even when other hints
    // (BPM / key) tip the balance.
    if (category && c.category === category && nameContribution === 0) {
      score += 0.2;
      matchedOn.push('attribute-only');
    }

    return { candidate: c, score, matchedOn };
  });

  return decide(scored, tokens);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Compute the name-score component (0..0.9 effective) and append the
 * matched dimension labels to `matchedOn`. We pick the highest tier that
 * fires and add only that — don't double-credit a substring inside a
 * word-boundary match.
 */
function scoreName(name: string, cleaned: string, matchedOn: string[]): number {
  const a = name.toLowerCase();
  const b = cleaned.toLowerCase();
  if (!a || !b) return 0;

  if (a === b) {
    matchedOn.push('exact-name');
    return W_EXACT_NAME;
  }
  if (matchesWordBoundary(a, b)) {
    matchedOn.push('word-boundary');
    return W_WORD_BOUNDARY;
  }
  if (a.includes(b)) {
    matchedOn.push('substring');
    return W_SUBSTRING;
  }
  // Fuzzy match — only worthwhile when lengths are reasonably close so
  // a 3-char query doesn't fuzzy-match an 18-char name.
  const dist = editDistance(a, b);
  const longer = Math.max(a.length, b.length);
  if (longer === 0) return 0;
  const similarity = 1 - dist / longer;
  if (similarity >= 0.7) {
    matchedOn.push('fuzzy');
    return W_FUZZY_MAX * similarity;
  }
  return 0;
}

function matchesWordBoundary(haystack: string, needle: string): boolean {
  // "synth lead" matches "Synth Lead 2" and "synth-lead-extra" but not
  // "monosynth ladder". Split haystack on non-alphanum and look for the
  // contiguous run of needle words.
  const haystackWords = haystack.split(/[^a-z0-9]+/u).filter((w) => w);
  const needleWords = needle.split(/[^a-z0-9]+/u).filter((w) => w);
  if (needleWords.length === 0) return false;
  outer: for (let i = 0; i + needleWords.length <= haystackWords.length; i++) {
    for (let j = 0; j < needleWords.length; j++) {
      if (haystackWords[i + j] !== needleWords[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Standard Levenshtein. Iterative, O(n*m) — fine at the sizes we hit
 * (<= 64 chars per name).
 */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  let prev = new Array<number>(bl + 1);
  let curr = new Array<number>(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;
  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    for (let j = 1; j <= bl; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[bl];
}

function matchPlugin(
  p: { name?: string; id?: string },
  hint: string,
): boolean {
  const lower = hint.toLowerCase();
  return (
    (p.name ?? '').toLowerCase().includes(lower) ||
    (p.id ?? '').toLowerCase().includes(lower)
  );
}

function applyStateRanking<T extends TrackCandidate>(
  candidates: CandidateScore<T>[],
  state: StateHint,
  weight: number,
): void {
  // Find the candidates that satisfy the state filter, then award the
  // weight to ALL of them (no half-bonuses). For ranked-state queries
  // ('loudest', 'quietest', 'recent') only the winning candidate gets
  // the bonus — that's what makes "the loudest track" auto-pick.
  if (state === 'muted') {
    for (const c of candidates) {
      if (c.candidate.muted) {
        c.score = c.score + weight;
        c.matchedOn.push('state:muted');
      }
    }
  } else if (state === 'soloed') {
    for (const c of candidates) {
      if (c.candidate.solo) {
        c.score = c.score + weight;
        c.matchedOn.push('state:soloed');
      }
    }
  } else if (state === 'loudest') {
    let best: CandidateScore<T> | undefined;
    for (const c of candidates) {
      const v = c.candidate.volume ?? 0;
      if (!best || (best.candidate.volume ?? 0) < v) best = c;
    }
    if (best) {
      best.score = best.score + weight;
      best.matchedOn.push('state:loudest');
    }
  } else if (state === 'quietest') {
    let best: CandidateScore<T> | undefined;
    for (const c of candidates) {
      const v = c.candidate.volume ?? Number.POSITIVE_INFINITY;
      if (!best || (best.candidate.volume ?? Number.POSITIVE_INFINITY) > v) best = c;
    }
    if (best) {
      best.score = best.score + weight;
      best.matchedOn.push('state:quietest');
    }
  } else if (state === 'recent') {
    let best: CandidateScore<T> | undefined;
    for (const c of candidates) {
      const ts = c.candidate.updatedAt ?? 0;
      if (!best || (best.candidate.updatedAt ?? 0) < ts) best = c;
    }
    if (best) {
      best.score = best.score + weight;
      best.matchedOn.push('state:recent');
    }
  }
}

/**
 * Apply the auto-pick / ambiguous / not-found decision rule.
 *
 * Three checks, in order:
 *
 *   1. If no candidate hits AMBIGUOUS_FLOOR → `not_found`.
 *   2. If exactly one candidate is above the floor → `resolved`. (When
 *      a single dimension uniquely identifies a candidate — e.g. only
 *      one track has the matching role, or only one is muted — that's
 *      the answer regardless of absolute score.)
 *   3. If 2+ survivors AND top.score >= AUTO_PICK_MIN_SCORE AND
 *      gap >= AUTO_PICK_MIN_GAP → `resolved` (top is decisively ahead).
 *   4. Otherwise → `ambiguous` (return all survivors).
 */
function decide<T>(
  candidates: CandidateScore<T>[],
  tokens: SelectorTokens,
): ResolveResult<T> {
  if (candidates.length === 0) {
    const result: ResolveResult<T> = { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
    sampleTelemetry(result, candidates, tokens);
    return result;
  }
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  const top = sorted[0];

  if (top.score < AMBIGUOUS_FLOOR) {
    const result: ResolveResult<T> = { status: 'not_found', cleanedSelector: tokens.cleanedName, tokens };
    sampleTelemetry(result, sorted, tokens);
    return result;
  }

  const survivors = sorted.filter((c) => c.score >= AMBIGUOUS_FLOOR);
  if (survivors.length === 1) {
    const result: ResolveResult<T> = {
      status: 'resolved',
      match: top.candidate,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
    sampleTelemetry(result, sorted, tokens);
    return result;
  }

  const runnerScore = survivors[1].score;
  if (
    top.score >= AUTO_PICK_MIN_SCORE - SCORE_EPSILON &&
    top.score - runnerScore >= AUTO_PICK_MIN_GAP - SCORE_EPSILON
  ) {
    const result: ResolveResult<T> = {
      status: 'resolved',
      match: top.candidate,
      cleanedSelector: tokens.cleanedName,
      tokens,
    };
    sampleTelemetry(result, sorted, tokens);
    return result;
  }

  const result: ResolveResult<T> = {
    status: 'ambiguous',
    candidates: survivors,
    cleanedSelector: tokens.cleanedName,
    tokens,
  };
  sampleTelemetry(result, sorted, tokens);
  return result;
}

// ---------------------------------------------------------------------------
// Telemetry — sample resolutions so we can spot miscategorization patterns
// across Errantry runs without paying a per-call log line.
// ---------------------------------------------------------------------------

/**
 * Snapshot a resolution decision. Captures enough context to debug a
 * miscategorization later: the cleaned selector, what was extracted, the
 * top few candidates with their `matchedOn[]`, and the final status.
 *
 * `success` is a derived flag (true for `resolved`, false for the other two)
 * so external collectors can compute a "miscategorization rate" without
 * needing to know the resolver's status taxonomy.
 */
export interface ResolutionTelemetryEvent {
  status: ResolveStatus;
  success: boolean;
  cleanedSelector: string;
  selectorHints: SelectorTokens;
  topCandidates: Array<{
    score: number;
    matchedOn: string[];
    candidateName?: string;
    candidateId?: string;
  }>;
  gap?: number;
}

type TelemetryListener = (event: ResolutionTelemetryEvent) => void;

let telemetryListener: TelemetryListener | null = null;
const TELEMETRY_SAMPLE_RATE = 0.01;

/**
 * Install a listener that receives sampled resolution events. Used by
 * tests + future analytics piping. Passing `null` removes the listener.
 */
export function setResolutionTelemetryListener(listener: TelemetryListener | null): void {
  telemetryListener = listener;
}

/** Test seam — invoke the listener for every resolution (not 1% sampled). */
let telemetryAlwaysOn = false;
export function _setResolutionTelemetryAlwaysOnForTests(on: boolean): void {
  telemetryAlwaysOn = on;
}

function sampleTelemetry<T>(
  result: ResolveResult<T>,
  sorted: CandidateScore<T>[],
  tokens: SelectorTokens,
): void {
  if (!telemetryListener) return;
  if (!telemetryAlwaysOn && Math.random() >= TELEMETRY_SAMPLE_RATE) return;

  const top = sorted.slice(0, 3).map((c) => {
    const cand = c.candidate as { name?: unknown; filename?: unknown; id?: unknown };
    const name =
      typeof cand.name === 'string'
        ? cand.name
        : typeof cand.filename === 'string'
          ? cand.filename
          : undefined;
    const id = typeof cand.id === 'string' ? cand.id : undefined;
    return {
      score: c.score,
      matchedOn: c.matchedOn,
      candidateName: name,
      candidateId: id,
    };
  });

  const gap =
    sorted.length >= 2 ? sorted[0].score - sorted[1].score : undefined;

  try {
    telemetryListener({
      status: result.status,
      success: result.status === 'resolved',
      cleanedSelector: tokens.cleanedName,
      selectorHints: tokens,
      topCandidates: top,
      ...(gap !== undefined && { gap }),
    });
  } catch (err) {
    console.warn('[EntityResolver] telemetry listener threw:', err);
  }
}
