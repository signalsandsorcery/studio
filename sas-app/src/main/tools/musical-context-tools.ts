/**
 * Musical-context tools (Phase 1d).
 *
 *   - get_musical_context: returns active scene's key/BPM/chords/genre
 *   - set_musical_context: updates BPM and/or chord progression and/or genre
 *
 * Both require an active scene. They expose an agent-friendly shape —
 * key becomes "A minor" (not {tonic:'A', mode:'minor'}), chords become
 * "Am - F - C - G" (not structured objects). The service boundary keeps
 * the structured form for storage.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { requireActiveScene } from './lib/prerequisites';
import {
  assertDenseChordGrid,
  collapseStoredChords,
  isDenseChordGrid,
  type StoredChordEntry,
} from '../../shared/utils/chord-grid';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { expandCellsToBeats, parseProgressionCells } from '../../music-engine/services/progression-grammar';

// -----------------------------------------------------------------------------
// Shared types — the internal, structured shape of a chord progression.
// These are the shape saveChordProgression() expects (the canonical dense
// per-beat grid: position === array index, 4 entries per bar).
// -----------------------------------------------------------------------------

type StructuredChord = StoredChordEntry;

interface StructuredKey {
  tonic: string;
  mode: string;
}

/** A parsed chord token before grid expansion (one token = one bar). */
interface ChordToken {
  root: string;
  quality: string;
}

// -----------------------------------------------------------------------------
// get_musical_context
// -----------------------------------------------------------------------------

export const get_musical_context: ToolDefinition = {
  name: 'get_musical_context',
  deferLoading: true,
  cli: {
    command: 'context get',
    examples: [
      'sas context get',
      'sas --json context get',
    ],
  },
  description: `Return the active scene's musical context: key, BPM (live from engine), time signature, chord progression, and genre.

WHEN TO USE: User asks "what's the BPM?", "what key is this in?", "what are the chords?", "what genre is this?". Also call before generating MIDI to remind yourself of the current context.
WHEN NOT TO USE: For project-level details (path, last-opened), use list_projects or project_get_status. For tempo alone, the lighter-weight dsl_get_tempo_info also works.
INPUTS: scene (optional): the scene id or name to read; omit for the focus scene (the active one; a scene_create does not move it).
OUTPUTS: success → { changes: { key, bpm, timeSignature, chordProgression, genre, bpmStale } }. key="A minor" or "C major" style. timeSignature="N/D" (the scene's meter, e.g. "4/4", "3/4"; a subdivided bar has one slot per denominator beat). chordProgression="Am - F - C - G" (one chord per bar), or bar-cell form "Am | F . G7 . | C" when the harmony changes mid-bar (slots per subdivided bar = the meter's numerator, "." holds the previous chord), or null if none. bpmStale=true when the engine was unreachable and we fell back to 120. Failure → { suggestion } for no-project / no-active-scene.`,
  inputSchema: { type: 'object', properties: { scene: { type: 'string', description: 'Scene id or name. Omit for the focus scene.' } }, required: [] },
  async handler(): Promise<OperationResult> {
    const check = requireActiveScene('get_musical_context');
    if (!check.ok) return check.errorResult;

    try {
      // The scene's key, meter, chords and genre were the retired music DB's (D-672): the read threw into the failure below.
      throw new LegacyDatabaseRetiredError('get_musical_context: the scene row');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'get_musical_context',
        message: 'Failed to load musical context',
        error: msg,
      };
    }
  },
};

// -----------------------------------------------------------------------------
// set_musical_context
// -----------------------------------------------------------------------------

export const set_musical_context: ToolDefinition = {
  name: 'set_musical_context',
  deferLoading: true,
  cli: {
    command: 'context set',
    examples: [
      'sas context set --bpm 90 --key C',
      'sas run set_musical_context -p bpm=90 -p key=C',
    ],
  },
  description: `Update the active scene's BPM, key + chord progression, and/or genre. Any subset of fields is allowed; at least one must be provided. Key/chords/genre are CONTRACT fields — locked once the scene has any tracks (BPM stays editable).

WHEN TO USE: User asks to change the tempo ("make it 90 BPM", "slow it down to 85"), switch keys ("switch to A minor"), change the chords ("use Am-F-C-G instead"), or tag the genre ("this is lo-fi hip hop") — on a scene that has NO tracks yet. Always pass idempotencyKey if the agent may retry.
WHEN NOT TO USE: For BPM only, dsl_set_tempo is a simpler single-purpose tool. For track-level MIDI regeneration (which infers key from context), use dsl_generate_midi. On a scene that already has tracks, key/chords/genre are LOCKED — delete the tracks or create a new scene (compose_contract) instead of calling this.
INPUTS: bpm=90 (number 20-960, optional), key="A minor" (string, optional — required if chords provided), chords (string, optional; tiled/trimmed to the scene's bar count): either dash-separated with one chord per BAR ("Am - F - C - G"), or bar-cells separated by "|" where a cell is one chord OR space-separated beat slots — one slot per denominator beat of the scene's meter (4 in 4/4) — with "." holding the previous chord ("Am | F . G7 . | C" puts G7 on beats 3-4 of a 4/4 bar 2), genre="lo-fi" (string, optional), scene="Verse" or a scene id (optional; omit for the focus scene, which a scene_create does NOT move: pass the new scene's id to set its context). At least one field besides scene required.
OUTPUTS: success → { changes: { bpm?, key?, chords?, genre?, sceneId, sceneName } } (the scene written) and emits bpm:changed when bpm changed. Failure → { suggestion } for no project/scene, bad BPM range, unparseable chords, empty params, or a locked contract (scene has tracks — remediation says to delete tracks / new scene / re-roll).`,
  inputSchema: {
    type: 'object',
    properties: {
      bpm: { type: 'number', description: 'Tempo in BPM (20–960).' },
      key: { type: 'string', description: 'Musical key e.g. "A minor", "C major". Required if chords provided.' },
      chords: {
        type: 'string',
        description: 'Chord progression, dash-separated. e.g. "Am - F - C - G".',
      },
      genre: { type: 'string', description: 'Genre tag e.g. "lo-fi hip hop".' },
      scene: { type: 'string', description: 'Scene id or name to update. Omit for the focus scene (a scene_create does not move the focus: pass the new scene here).' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const check = requireActiveScene('set_musical_context');
    if (!check.ok) return check.errorResult;

    const bpm = params.bpm as number | undefined;
    const keyStr = params.key as string | undefined;
    const chordsStr = params.chords as string | undefined;
    const genre = params.genre as string | undefined;

    if (bpm === undefined && !keyStr && !chordsStr && genre === undefined) {
      return {
        success: false,
        action: 'set_musical_context',
        message: 'No fields provided',
        error: 'At least one of bpm, key+chords, or genre must be provided',
        suggestion: 'Pass bpm=<n>, chords="..." with key="...", or genre="..." (or any combination).',
      };
    }

    // Contract lock: key/chords/genre are part of the scene's CONTRACT, and
    // the contract is locked once the scene has content (tracks / audio
    // tracks / sample tracks) — the same lock setSceneBars and
    // setSceneTimeSignature enforce, previously missing here (agents could
    // rewrite the chords under a fully-built scene). bpm stays UNLOCKED —
    // tempo is engine-global (dsl_set_tempo parity), not contract state.
    // The contract lock counted the scene's tracks in the retired music DB (D-672), whose read threw and allowed the
    // write: there is no lock check on this legacy route (core projects take the core route).

    // BPM range validation (same as dsl_set_tempo)
    if (bpm !== undefined && (bpm < 20 || bpm > 960)) {
      return {
        success: false,
        action: 'set_musical_context',
        message: `BPM ${bpm} is out of range`,
        error: 'BPM out of range',
        suggestion: 'Choose a BPM between 20 and 960. Typical music sits in 60–180 BPM.',
      };
    }

    try {
      const engine = await getSharedEngine();
      const changes: Record<string, unknown> = {};
      const events = [] as ReturnType<typeof makeDomainEvent>[];

      if (bpm !== undefined) {
        const result = await engine.transportSetBPM(bpm);
        if (!result.ok) {
          return {
            success: false,
            action: 'set_musical_context',
            message: 'Failed to set BPM',
            error: result.error ?? 'engine rejected transportSetBPM',
          };
        }
        changes.bpm = bpm;
        events.push(makeDomainEvent('bpm:changed', { bpm }));
      }

      if (chordsStr) {
        if (!keyStr) {
          return {
            success: false,
            action: 'set_musical_context',
            message: 'chords requires a key',
            error: 'Missing key',
            suggestion: 'Pass both key="A minor" and chords="Am - F - C - G" together.',
          };
        }
        const parsedKey = parseKey(keyStr);
        const tokens = parseChordTokens(chordsStr);
        if (tokens.length === 0) {
          return {
            success: false,
            action: 'set_musical_context',
            message: 'Could not parse chord progression',
            error: 'Chords parse error',
            suggestion: 'Use dash-separated chord symbols, e.g. "Am - F - C - G".',
          };
        }

        // Dash list: one token = one bar. Pipe grammar ("Am | F . G7 ."):
        // one bar-cell per bar with "." holding the previous chord — the
        // agent's way to author sub-bar harmony. Either way the result is
        // tiled/trimmed to the scene's bar count and expanded to the
        // canonical DENSE slot grid (position === index, slotsPerBar =
        // the meter's numerator entries per bar; 4 in 4/4) — the invariant
        // every reader (grid, previewer, generation context) indexes by. The
        // old sparse write (position = i*4, length = token count) left
        // undefined gaps in per-beat readers.
        // The scene's stored meter was the retired music DB's (D-672): the read failed into the 4/4 default.
        const slotsPerBar = tryParseTimeSignature('4/4')?.slotsPerBar ?? 4;
        // Cell grammar is signalled by a bar separator OR a standalone hold
        // token ("Am . G7 ." — a single subdivided bar needs no pipe).
        const usesCellGrammar =
          chordsStr.includes('|') || /(^|\s)[./%](\s|$)/.test(chordsStr.trim());
        const cellCount = usesCellGrammar ? parseProgressionCells(chordsStr).length : tokens.length;
        const bars = cellCount; // the stored scene length was the retired music DB's (D-672): the read failed
        const chords = usesCellGrammar
          ? expandCellsToDenseGrid(chordsStr, bars, parsedKey, slotsPerBar)
          : expandTokensToDenseGrid(tokens, bars, slotsPerBar);
        if (chords.length === 0) {
          return {
            success: false,
            action: 'set_musical_context',
            message: 'Could not parse chord progression',
            error: 'Chords parse error',
            suggestion: 'Use dash-separated chords ("Am - F - C - G") or bar-cells ("Am | F . G7 ." — one slot per denominator beat, "." holds).',
          };
        }
        assertDenseChordGrid(chords, bars, 'set_musical_context', slotsPerBar);

        // The progression went to the retired music DB (D-672) through the binding service, which binds no project and
        // saved nothing.
        changes.key = keyStr;
        changes.chords = chordsStr;
      }

      if (genre !== undefined) {
        // The scene's genre was the retired music DB's (D-672): the binding service's write refused, and so does this
        // (the catch below answers the failure, as before).
        throw new LegacyDatabaseRetiredError('set_musical_context: the scene genre row');
      }

      return {
        success: true,
        action: 'set_musical_context',
        message: buildSetMessage(changes),
        changes,
        events: events.length > 0 ? events : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'set_musical_context',
        message: 'Failed to set musical context',
        error: msg,
      };
    }
  },
};

function buildSetMessage(changes: Record<string, unknown>): string {
  const parts: string[] = [];
  if (changes.bpm !== undefined) parts.push(`bpm=${changes.bpm}`);
  if (changes.key) parts.push(`key=${changes.key}`);
  if (changes.chords) parts.push(`chords=${changes.chords}`);
  if (changes.genre !== undefined) parts.push(`genre=${changes.genre}`);
  return `Updated scene context: ${parts.join(', ')}`;
}

// -----------------------------------------------------------------------------
// Parsing helpers (also used in tests via module exports for coverage).
// -----------------------------------------------------------------------------

function formatKey(tonic: string | null, mode: string | null): string | null {
  if (!tonic) return null;
  return mode ? `${tonic} ${mode}` : tonic;
}

function formatChords(chords: StructuredChord[] | null, slotsPerBar: number = 4): string | null {
  if (!chords || chords.length === 0) return null;

  // Sub-bar harmony renders in the bar-cell grammar ("Am | F . G7 . | C")
  // so what the agent reads is exactly what set_musical_context accepts.
  // A bar-cell has slotsPerBar slots (= the scene meter's numerator; 4 in
  // 4/4). Only DENSE grids can be judged bar-by-bar; anything else (legacy
  // sparse rows) falls through to the compact collapsed form.
  if (isDenseChordGrid(chords) && chords.length % slotsPerBar === 0) {
    const labels = chords.map((c) => `${c.root}${c.quality}`);
    const bars = labels.length / slotsPerBar;
    const cells: string[] = [];
    let hasSubBar = false;
    for (let bar = 0; bar < bars; bar++) {
      const barLabels = labels.slice(bar * slotsPerBar, bar * slotsPerBar + slotsPerBar);
      if (barLabels.every((l) => l === barLabels[0])) {
        cells.push(barLabels[0]);
        continue;
      }
      hasSubBar = true;
      cells.push(
        barLabels
          .map((label, beat) => (beat > 0 && label === barLabels[beat - 1] ? '.' : label))
          .join(' '),
      );
    }
    if (hasSubBar) return cells.join(' | ');
  }

  // Collapse per-beat runs so a densely-stored bar-aligned progression reads
  // as the chords the listener hears ("Am - F - C - G"), not one label per
  // beat. Legacy sparse rows (single entries at positions 0, 4, 8...)
  // collapse to the same labels they always produced.
  return collapseStoredChords(chords)
    .map((s) => `${s.root}${s.quality}`)
    .join(' - ');
}

function parseKey(raw: string): StructuredKey {
  const trimmed = raw.trim();
  // "A minor" / "C major" / "F# minor"
  const match = trimmed.match(/^([A-G][#b]?)\s+(major|minor)$/i);
  if (match) {
    return { tonic: match[1].toUpperCase(), mode: match[2].toLowerCase() };
  }
  // Fallback: just the tonic
  return { tonic: trimmed.toUpperCase(), mode: 'major' };
}

function parseChordTokens(raw: string): ChordToken[] {
  const tokens = raw
    .split(/[-,]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const chords: ChordToken[] = [];
  for (const token of tokens) {
    // Accept forms: "Am", "A", "Amaj", "A7", "Am7", "F", "F#m", "C", "G"
    const match = token.match(/^([A-G][#b]?)(.*)$/);
    if (!match) continue;
    const root = match[1].toUpperCase();
    const quality = normalizeQuality(match[2]);
    chords.push({ root, quality });
  }
  return chords;
}

/**
 * Expand per-bar chord tokens into the canonical dense slot grid.
 * Tokens are tiled when there are fewer than `bars` (Am-F on a 4-bar scene →
 * Am F Am F) and trimmed when there are more; each bar becomes `slotsPerBar`
 * identical slot entries (= the scene meter's numerator; 4 in 4/4) with
 * absolute positions, so the result always satisfies
 * `chords.length === bars * slotsPerBar` and `position === index`.
 */
function expandTokensToDenseGrid(
  tokens: ChordToken[],
  bars: number,
  slotsPerBar: number = 4,
): StructuredChord[] {
  const chords: StructuredChord[] = [];
  for (let bar = 0; bar < bars; bar++) {
    const token = tokens[bar % tokens.length];
    for (let slot = 0; slot < slotsPerBar; slot++) {
      chords.push({
        root: token.root,
        quality: token.quality,
        position: bar * slotsPerBar + slot,
      });
    }
  }
  return chords;
}

/** Parse one concrete chord slot ("Am", "F#m7", "A:min") to a token, or null. */
function parseConcreteChordSlot(slot: string): ChordToken | null {
  const match = slot.match(/^([A-Ga-g][#b]?):?(.*)$/);
  if (!match) return null;
  return { root: match[1].toUpperCase(), quality: normalizeQuality(match[2]) };
}

/**
 * Expand a bar-cell grammar string ("Am | F . G7 .") into the dense slot
 * grid. Cells are tiled/trimmed to `bars`; "." (and invalid slots) hold the
 * previous slot's chord; a leading hold resolves to the key's tonic triad.
 * `slotsPerBar` (= the scene meter's numerator; default 4) sets the grid
 * stride. Returns [] when no cell contains a sounding chord.
 */
function expandCellsToDenseGrid(
  raw: string,
  bars: number,
  key: StructuredKey,
  slotsPerBar: number = 4,
): StructuredChord[] {
  const cells = parseProgressionCells(raw);
  const anySounding = cells.flat().some((slot) => parseConcreteChordSlot(slot) !== null);
  if (cells.length === 0 || !anySounding) return [];

  const tonic: ChordToken = { root: key.tonic, quality: key.mode === 'minor' ? 'm' : '' };
  const beats = expandCellsToBeats<ChordToken>(
    cells,
    bars,
    (slot) => parseConcreteChordSlot(slot),
    tonic,
    slotsPerBar,
  );
  return beats.map((token, i) => ({ root: token.root, quality: token.quality, position: i }));
}

function normalizeQuality(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || /^(maj|major)$/i.test(trimmed)) return '';
  if (/^(m|min|minor)$/i.test(trimmed)) return 'm';
  return trimmed; // preserve anything else (7, maj7, sus, dim, etc.)
}

// Exported for unit testing
export const _internals = {
  parseKey,
  parseChordTokens,
  expandTokensToDenseGrid,
  expandCellsToDenseGrid,
  parseConcreteChordSlot,
  formatKey,
  formatChords,
};

export const musicalContextTools: ToolDefinition[] = [get_musical_context, set_musical_context];
