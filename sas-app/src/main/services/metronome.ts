/**
 * The metronome on Desktop: one click, made by the engine from the scene's meter. This file is
 * the one path to it: the tools call it (headless first), and the button calls the tools.
 *
 * - The click is the ENGINE's. Nothing here, and nothing in the page, makes a sound or runs a timer. An engine that
 *   has no click (`transport.getMetronome` answers `METHOD_NOT_FOUND`) is reported as unsupported with the reason, a
 *   set is refused and changes nothing.
 * - On or off is a preference of this computer (`<userData>/metronome.json`), as Web keeps its own in the browser. It
 *   is not in a project and not on the undo stack. The engine starts with the click off; a read puts the engine where
 *   the preference is, and so does every open of a project (`metronomeFollowsEngine`): a restarted engine clicks again
 *   with no page and no tool call.
 * - A set is done when the engine says so: the answer is the engine's own state, and the preference is written only
 *   then.
 */
import * as fs from 'fs';
import * as path from 'path';

/** The `settings:changed` key a switch of the click announces (the button re-reads on it). */
export const METRONOME_SETTING_KEY = 'transport.metronomeEnabled';

/** What the user is told while the engine has no click. */
export const METRONOME_UNSUPPORTED = 'This version of the audio engine has no metronome yet. Nothing was changed.';

export interface MetronomeState {
  /** The click is on (in the engine). False whenever it is not supported. */
  enabled: boolean;
  /** The engine can click. */
  supported: boolean;
  /** Why not, when it cannot. */
  reason?: string;
}

export class MetronomeError extends Error {
  constructor(public readonly code: 'INVALID_PARAMS' | 'METRONOME_UNAVAILABLE' | 'ENGINE_ERROR', message: string) {
    super(message);
    this.name = 'MetronomeError';
  }
}

type Reply = { ok: boolean; data?: unknown; error?: string; errorCode?: string };

export interface MetronomeEngine {
  transportGetMetronome(): Promise<Reply>;
  transportSetMetronome(enabled: boolean): Promise<Reply>;
}

export interface MetronomeDeps {
  engine(): Promise<MetronomeEngine>;
  /** This computer's preference; false when none was ever written or it cannot be read. */
  readPreference(): boolean;
  writePreference(enabled: boolean): void;
}

function preferenceFile(): string {
  // Required late: tests and headless starts replace the deps before any call.
  const { app } = require('electron') as typeof import('electron');
  return path.join(app.getPath('userData'), 'metronome.json');
}

function readPreferenceFile(): boolean {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(preferenceFile(), 'utf8'));
    return typeof raw === 'object' && raw !== null && 'enabled' in raw && raw.enabled === true;
  } catch {
    return false;
  }
}

function writePreferenceFile(enabled: boolean): void {
  const file = preferenceFile();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ enabled })}\n`);
  fs.renameSync(tmp, file);
}

const DEFAULT_DEPS: MetronomeDeps = {
  engine: async () => (await import('../../audio-engine/engine-client')).getSharedEngine(),
  readPreference: readPreferenceFile,
  writePreference: writePreferenceFile,
};

let deps: MetronomeDeps = DEFAULT_DEPS;

export function _setMetronomeDepsForTests(next: Partial<MetronomeDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
}

/** The engine's own answer, or null when the reply does not say on or off. */
function enabledOf(reply: Reply): boolean | null {
  const d = reply.data;
  return typeof d === 'object' && d !== null && 'enabled' in d && typeof d.enabled === 'boolean' ? d.enabled : null;
}

const UNSUPPORTED: MetronomeState = { enabled: false, supported: false, reason: METRONOME_UNSUPPORTED };

function failed(what: string, reply: Reply): MetronomeError {
  return new MetronomeError('ENGINE_ERROR', `${what}: ${reply.error ?? reply.errorCode ?? 'the audio engine did not answer'}`);
}

/**
 * The click's state. When the engine's differs from this computer's preference (the engine was started since), the
 * engine is put where the preference is, and the answer is what the engine then says.
 */
export async function getMetronome(): Promise<MetronomeState> {
  const engine = await deps.engine();
  const read = await engine.transportGetMetronome();
  if (!read.ok) {
    if (read.errorCode === 'METHOD_NOT_FOUND') return UNSUPPORTED;
    throw failed('The metronome could not be read', read);
  }
  const now = enabledOf(read);
  if (now === null) throw new MetronomeError('ENGINE_ERROR', 'The metronome could not be read: the audio engine did not say on or off');
  const wanted = deps.readPreference();
  if (now === wanted) return { enabled: now, supported: true };
  const put = await engine.transportSetMetronome(wanted);
  const after = put.ok ? enabledOf(put) : null;
  // The preference could not be applied: say what the engine is doing, never what was wished.
  return { enabled: after ?? now, supported: true };
}

/** Switch the click. Refused, with nothing changed, on an engine that has none. */
export async function setMetronome(enabled: unknown): Promise<MetronomeState> {
  if (typeof enabled !== 'boolean') throw new MetronomeError('INVALID_PARAMS', 'enabled must be true or false.');
  const engine = await deps.engine();
  const put = await engine.transportSetMetronome(enabled);
  if (!put.ok) {
    if (put.errorCode === 'METHOD_NOT_FOUND') throw new MetronomeError('METRONOME_UNAVAILABLE', METRONOME_UNSUPPORTED);
    throw failed(`The metronome could not be switched ${enabled ? 'on' : 'off'}`, put);
  }
  const now = enabledOf(put);
  if (now !== enabled) {
    throw new MetronomeError('ENGINE_ERROR', `The metronome could not be switched ${enabled ? 'on' : 'off'}: the audio engine says it is ${now === null ? 'in an unknown state' : now ? 'on' : 'off'}`);
  }
  deps.writePreference(enabled);
  return { enabled: now, supported: true };
}

/**
 * Apply this computer's preference whenever the engine says it is ready (`projectLoaded`: an open, and the reopen after
 * an engine restart), then tell the button to read again. `subscribe` and `announce` are the app's; returns the
 * unsubscribe. An engine that cannot answer is left as it is: the next read reports it.
 */
export function metronomeFollowsEngine(
  subscribe: (listener: (event: { eventName: string }) => void) => () => void,
  announce: () => void
): () => void {
  return subscribe((event) => {
    if (event.eventName !== 'projectLoaded') return;
    void getMetronome().then(announce, (err: unknown) => {
      console.warn(`[Metronome] not applied to the engine: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}
