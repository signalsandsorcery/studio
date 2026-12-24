/**
 * What the engine refused for, where the app acts on it: nobody else reads the engine's words. An engine that names the
 * cause (`error.data.details.cause`) is believed; the words are read only from one that does not name it yet and sends
 * INTERNAL_ERROR, or no code, for all of these.
 */
const CAUSES = [
  'trackNotFound', 'sceneNotFound', 'deckNotFound', 'pluginNotFound', 'parameterNotFound', 'fileNotFound',
  'missingParameter', 'playbackNotRunning', 'parameterNotTaken', 'noOutputDevice',
] as const;
export type EngineCause = (typeof CAUSES)[number];

const CODES: Readonly<Record<string, EngineCause>> = { TRACK_NOT_FOUND: 'trackNotFound', SCENE_NOT_FOUND: 'sceneNotFound' };
/** The words of the engines before the cause had a name of its own. */
const WORDS: readonly (readonly [RegExp, EngineCause])[] = [
  [/\btrack not found\b/i, 'trackNotFound'], [/\bscene not found\b/i, 'sceneNotFound'],
  [/\bdeck not found\b/i, 'deckNotFound'], [/\bplugin not found\b/i, 'pluginNotFound'],
  [/\bfailed to set parameter\b/i, 'parameterNotTaken'], [/\bplayback is not running\b/i, 'playbackNotRunning'],
  [/^no audio output device available$/i, 'noOutputDevice'], [/ is required\b/i, 'missingParameter'],
];

/** The cause of a refused call, or null: it was not refused, or for something the app does not know. */
export function engineCause(reply: { ok: boolean; error?: string; errorCode?: string; details?: unknown }): EngineCause | null {
  if (reply.ok) return null;
  const named = (reply.details as { cause?: unknown } | null | undefined)?.cause;
  if (named !== undefined) return CAUSES.find((cause) => cause === named) ?? null;
  const { errorCode, error = '' } = reply;
  if (errorCode && CODES[errorCode]) return CODES[errorCode];
  if (errorCode && errorCode !== 'INTERNAL_ERROR' && errorCode !== 'NOT_FOUND') return null;
  return WORDS.find(([words]) => words.test(error))?.[1] ?? null;
}
