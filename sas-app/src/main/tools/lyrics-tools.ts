/**
 * S-406 (D-206) — the song's words as agent tools: read the song lyric document, write one section, write the song
 * description, pin the takes. ONE writer path for every door: the Lyrics tab (tools:execute), the agent (HTTP / MCP
 * / chat) and the plugins (SDK 3.24.0 `setSectionLyrics` / `setSongDescription` reach `lyrics_set_section` /
 * `lyrics_set_description` through `executeAppTool`, so their intents carry the plugin actor).
 *
 * The document is host state: one per arrangement, keyed by placement (`instanceId`), stored beside the arrangement
 * (`arranger/song-lyrics-store.ts`) and never in the cloud document. The rules are the SDK's
 * (`@signalsandsorcery/plugin-sdk/song-lyrics`): caps (`SONG_LYRICS_LIMITS`: 64 lines × 300 characters per
 * section, 40 hints of 600, a 2000-character description — the Synth V sheet's own limits `CHAT_MAX_TURNS_PER_VERSE`
 * / `CHAT_MAX_CHARS` / `MAX_GUIDANCE_LENGTH`), `sameAs` same scene / no loop, mirrors. A no-op write changes nothing
 * and answers `no_change` (no event).
 *
 * Take pins (D-206 #5): `lyrics_pin_takes` writes ONE undoable arrangement batch ("Song lyrics: takes") pinning every
 * section whose `take` is set.
 *
 * S-591C (D-879): these are the LEGACY handlers. On a core project the registry runs the core handlers
 * (core/core-lyrics-handlers.ts, which reuse `patchOfParams`); no legacy project is ever bound (the music DB is
 * retired, D-672), so every legacy handler stops at its `requireProject` gate. Their music-DB bodies (and the take-pin
 * batch a legacy take write scheduled) are gone; the gate's answer stays.
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { SONG_LYRICS_PATCH_KEYS } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import { requireProjectAsync } from './lib/prerequisites';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { SONG_LYRICS_TAKES_LABEL } from '../services/arranger/song-lyrics-service';

// ---------------------------------------------------------------------------
// lyrics_get
// ---------------------------------------------------------------------------

export const lyrics_get: ToolDefinition = {
  name: 'lyrics_get',
  scope: 'project',
  readOnly: true,
  deferLoading: true,
  cli: { command: 'lyrics get', examples: ['sas run lyrics_get'] },
  description: `The song's words: the arrangement's lyric document, section by section in SONG ORDER (one section per placement of a scene). Each section: instanceId, label ("Chorus (2)"), scene, startBar, bars, role (verse / chorus / bridge … as the model or the user set it; never guessed), lines (the words sung there, one line per phrase; a repeat's words resolved), locks (line indexes), hints (the section's words chat), sameAs (the placement it repeats), take (the take that sings it once rendered), voiceTrackDbId (the vocal reading that sings it; null = instrumental), status (empty | written | take-stale | rendered). Also the song description, spare verses (words whose placement was removed) and songWriters (registered tools that write the whole song).
WHEN TO USE: before writing or editing lyrics; "what are the words of the second verse?".
OUTPUTS: { changes: { projectId, arrangementId, description, sections: [...], spare, updatedAt, songWriters } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'lyrics_get';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-lyrics-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

// ---------------------------------------------------------------------------
// lyrics_set_section
// ---------------------------------------------------------------------------

/** The patch of a call: `patch` verbatim (the plugin path: unknown fields reach the SDK rules and are refused), or the known flat fields. */
export function patchOfParams(params: Record<string, unknown>): unknown {
  if (params.patch !== undefined) return params.patch;
  const out: Record<string, unknown> = {};
  for (const key of SONG_LYRICS_PATCH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const value = params[key];
    // The CLI / the tab may pass the lines as one text: one phrase per line.
    out[key] = key === 'lines' && typeof value === 'string' ? value.split(/\r?\n/) : value;
  }
  return out;
}

const SECTION_FIELDS = {
  lines: { type: ['array', 'string'], items: { type: 'string' }, description: 'The words sung in this section, one string per phrase (or one text, one phrase per line)' },
  locks: { type: 'array', items: { type: 'integer' }, description: 'Locked line indexes (0-based); a rewrite keeps them' },
  hints: { type: 'array', description: 'The section\'s words chat, the whole thread: [{ role: "user" | "model", text, at }]' },
  role: { type: ['null', 'string'], description: 'The section\'s part in the song (verse, chorus, bridge … free text); null clears' },
  sameAs: { type: ['null', 'string'], description: 'Repeat the words of that placement (an instanceId of the SAME scene); null = this section gets its own words (vary)' },
  take: { type: ['null', 'integer'], description: '0-based take of the vocal reading that sings this section (the plugin records it after a render); null clears' },
  renderedSig: { type: ['null', 'string'], description: 'The signature of the lines the last render sang (songLinesSignature); null clears' },
  voiceTrackDbId: { type: ['null', 'string'], description: 'The vocal reading (its anchor track DB id) that sings here; null = instrumental' },
};

export const lyrics_set_section: ToolDefinition = {
  name: 'lyrics_set_section',
  scope: 'project',
  deferLoading: true,
  emits: ['lyrics:changed'],
  cli: {
    command: 'lyrics set-section',
    examples: [
      'sas run lyrics_set_section -p instance="Verse (2)" -p lines="first line\\nsecond line"',
      'sas run lyrics_set_section -p instanceId=<id> -p role=chorus',
      'sas run lyrics_set_section -p instance="the last chorus" -p sameAs=null',
    ],
  },
  description: `Write ONE section of the song's lyrics (one placement of a scene in the arrangement): its lines (one per sung phrase), locks, hints, role, repeat (sameAs), take or vocal reading. Only the fields you pass change; null clears role / sameAs / take / renderedSig. Setting a role also applies the chorus rule: later placements of the same scene with the same role that have no words of their own repeat this one (sameAs) — pass vary=true to skip that. Writing a section that another repeats rewrites its repeats too. Refused: a section that is not placed, lines on a section that repeats another (clear sameAs in the same call), sameAs to another scene or in a loop, over the caps (64 lines × 300 characters).
WHEN TO USE: "change the second verse's words", "the last chorus should have its own words" (sameAs=null), "this section is the bridge" (role). To write the whole song at once use the songWriters tool from lyrics_get. Rendering the words is still one Sing in each vocal scene.
INPUTS: instanceId, index (0-based song position) or instance (a label like "Chorus (2)" or "the second verse"); any of lines, locks, hints, role, sameAs, take, renderedSig, voiceTrackDbId; vary (optional).
OUTPUTS: { changes: { arrangementId, instanceId, instanceIds (every section that changed), repeats: [{ instanceId, sameAs }], sections: [...] } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      instanceId: { type: 'string', description: 'The section (from lyrics_get)' },
      index: { type: 'integer', description: 'Or its 0-based position in the song' },
      instance: { type: 'string', description: 'Or by name: its label ("Chorus (2)"), its scene ("the verse") or a position ("the second chorus")' },
      ...SECTION_FIELDS,
      vary: { type: 'boolean', description: 'Do not link repeated placements (the chorus rule) on this write' },
      patch: { type: 'object', description: 'Alternatively the whole patch as one object (the SDK shape)' },
    },
    required: [],
  },
  async handler(): Promise<OperationResult> {
    const action = 'lyrics_set_section';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-lyrics-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

// ---------------------------------------------------------------------------
// lyrics_set_description
// ---------------------------------------------------------------------------

export const lyrics_set_description: ToolDefinition = {
  name: 'lyrics_set_description',
  scope: 'project',
  deferLoading: true,
  emits: ['lyrics:changed'],
  cli: { command: 'lyrics set-description', examples: ['sas run lyrics_set_description -p description="a late-night confession, hopeful by the end"'] },
  description: `Set the song's one description — what the whole song is about, in a sentence or two ("a late-night confession, hopeful by the end"). The song writer reads it for every section. '' clears it; at most 2000 characters.
INPUTS: description.
OUTPUTS: { changes: { arrangementId, description } }.`,
  inputSchema: {
    type: 'object',
    properties: { description: { type: 'string', description: "The song's description; '' clears it" } },
    required: ['description'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'lyrics_set_description';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-lyrics-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

// ---------------------------------------------------------------------------
// lyrics_pin_takes
// ---------------------------------------------------------------------------

export const lyrics_pin_takes: ToolDefinition = {
  name: 'lyrics_pin_takes',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'lyrics pin-takes', examples: ['sas run lyrics_pin_takes'] },
  description: `Make the words follow their sections: every section of the song whose take is known (its vocal reading rendered it) is PINNED to that take in the arrangement, in ONE undoable arrangement step ("${SONG_LYRICS_TAKES_LABEL}"). After it, moving sections around moves their words with them instead of re-dealing takes by position. Sections without a take, or whose reading has no takes group, are left as they are (listed in skipped). Runs by itself after a render records takes; call it after reordering if a section sings the wrong verse. arrangement_assign_takes with no section puts every take back in position order.
OUTPUTS: { changes: { arrangementId, applied, pins: [{ instanceId, groupId, take, order, unchanged }], skipped: [{ instanceId, reason }] } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'lyrics_pin_takes';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const lyricsTools: ToolDefinition[] = [lyrics_get, lyrics_set_section, lyrics_set_description, lyrics_pin_takes];
