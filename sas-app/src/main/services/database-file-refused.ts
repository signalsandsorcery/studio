/**
 * S-747 (sas-engine-core S-743, ADR 0006 amendment S-743; branch s746-guard-followups 34da0d2e): the engine core never
 * reads a database file as audio. A regular file whose first 16 bytes are the SQLite 3 header is refused BY NAME:
 *   - the imports (`audio.import`, `audio.addClip`, `audio.addClipAtSample`, the sampler's `samplePath` and zones,
 *     `track.freezeSwap`) answer the JSON-RPC error `-32603` with `data.errorCode: 'DATABASE_FILE_REFUSED'` and
 *     `details: {path}`;
 *   - the file loads (`preview.loadFile`, `performanceDeck.loadFile` / `queueLoop`) answer `{success: false,
 *     errorCode: 'DATABASE_FILE_REFUSED', errorMessage}`, as D-384's `FILE_TOO_LONG_FOR_PREVIEW`.
 * The C++ engine never sends the code (it fails such a file as not audio), so a legacy-engine project behaves as before.
 *
 * The refusal is permanent for that file: never retryable (a retry reads the same 16 bytes). The mapping sites, all
 * in {@link DATABASE_FILE_REFUSED_MESSAGE}'s words:
 *   - core-project-session `describeOpenFailure`;
 *   - core-intents `coreWriteFailure` (every core write: the intents, freezeSwap's lane);
 *   - core-plugin-hosting `asWriteResult` (the hosting facade: audio.import, audio.addClip, the sampler) and
 *     `coreFailure` (its PluginError: INVALID_FORMAT, not ENGINE_ERROR);
 *   - core-sample-tracks: the sample-track clip adds (INVALID_FORMAT) and the core preview load (`startCorePreview`,
 *     the panels' previewSample and the `sample_preview` tool on core, whose fix core-sample-handlers names);
 *   - core-tool-result `mapCode` and next-steps-engine `engineFailureRemediation` (validation_failed, not retryable).
 * Deck B's `performanceDeck.loadFile` / `queueLoop` load the core's own renders (never a user file) and deck B is retired
 * (D-503): its refusal keeps the core's own message there.
 */

/** The core's error code for a database file given where audio is expected. */
export const DATABASE_FILE_REFUSED = 'DATABASE_FILE_REFUSED';

/** What the user (and the agent) is told. */
export const DATABASE_FILE_REFUSED_MESSAGE = 'That file is a database, not audio, so it was refused.';

/** The agent's next step: the same file can never succeed. */
export const DATABASE_FILE_REFUSED_FIX = 'Choose an audio file (WAV, AIFF, FLAC or MP3) instead; retrying the same file is refused again.';

/** The refusal's facts, when the core sent them. */
export interface DatabaseFileRefusal {
  path?: string;
}

interface Answer {
  ok?: boolean;
  data?: unknown;
  errorCode?: string;
  details?: unknown;
}

function pathOf(v: unknown): string | undefined {
  const p = v && typeof v === 'object' ? (v as Record<string, unknown>).path : undefined;
  return typeof p === 'string' && p.length > 0 ? p : undefined;
}

/**
 * The refusal, when this answer is the core's "a database file": an RPC error's `errorCode` (the imports) or a
 * `success: false` result carrying `errorCode` (the loads); else null.
 */
export function databaseFileRefused(answer: Answer | null | undefined): DatabaseFileRefusal | null {
  if (!answer) return null;
  if (answer.errorCode === DATABASE_FILE_REFUSED) {
    const path = pathOf(answer.details);
    return path ? { path } : {};
  }
  const data = (answer.data ?? null) as Record<string, unknown> | null;
  if (data && typeof data === 'object' && data.errorCode === DATABASE_FILE_REFUSED) {
    const path = pathOf(data.details) ?? pathOf(data);
    return path ? { path } : {};
  }
  return null;
}

/** The message with the file named, when the core named it. */
export function databaseFileRefusedMessage(r: DatabaseFileRefusal | null | undefined): string {
  return r?.path ? `${DATABASE_FILE_REFUSED_MESSAGE} (${r.path})` : DATABASE_FILE_REFUSED_MESSAGE;
}
