/**
 * Who has the engine's input open, each on its own:
 * - a take, from its preparing (the input is opened before the scene starts) to its answered stop;
 * - a command (`input_monitoring_start`), until a command closes the input;
 * - whoever shows its level. The settings page opens the input for that. The Recorder's panel opens nothing for its meter,
 *   but once a take has opened the input it stays open for the next one while the panel is seen.
 * It is closed two seconds after the last look, when neither of the others has it: the page or panel left by whatever way,
 * the window hidden, closed or gone. Studio in a browser has the same rule: asking for the level keeps the microphone open.
 */
import { AsyncLocalStorage } from 'async_hooks';

import type { RecordingInputReady } from '../shared/types/plugin-sdk.types';

export const CLOSES_AFTER_MS = 2000;
/** An input that is not open by then is not waited for. */
export const OPENS_WITHIN_MS = 1000;
/** A prepared take that has not started by then never will. */
export const HELD_FOR_MS = 10_000;
const NOT_OPEN = 'The input was not open after a second. If your computer asks whether Studio may use it, allow it. Otherwise check it in Settings, Audio In / Out. Then record again.';

let command = false;
let meter = false;
/** The input the settings page opened, and that it was closed because nobody looked: its next look opens it again. */
let shown = '';
let unseen = false;
let lastLook = 0;
let looking = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
const opensFor = new AsyncLocalStorage<'meter' | 'take'>();
/** Runs while a prepared take has not started. */
let held: ReturnType<typeof setTimeout> | null = null;
/** The input was closed before that take was prepared. */
let openedForTake = false;

/** The takes, as the recording store knows them: starting, live, stopping and "nobody knows" all have the input. */
interface Takes { read(): { phase: string }; watch(changed: () => void): () => void }
let takes: Takes | null = null;
const recording = (): boolean => takes !== null && takes.read().phase !== 'idle';

const engine = async (): Promise<import('./engine-client').EngineClient> => (await import('./engine-client')).getSharedEngine();

/** When a take has ended, the input goes to whoever shows its level. */
export function followTakes(control: Takes): () => void {
  takes = control;
  let ran = recording();
  return control.watch(() => {
    const runs = recording();
    // The prepared take has started: from now on the store tells when it ends.
    if (runs) forget();
    if (ran && !runs) {
      meter = true;
      lastLook = Date.now();
      watch();
    }
    ran = runs;
  });
}

/** A call is about to go to the engine; the answer is told to what comes back. A refused one changes nothing. */
export function noteInputCall(method: string): (ok: boolean) => void {
  const opens = method === 'audio.startInputMonitoring';
  if (!opens && method !== 'audio.stopInputMonitoring') return () => undefined;
  const whose = opensFor.getStore();
  if (opens && whose === 'take') return () => undefined;
  const before = { command, meter };
  if (!opens) command = meter = openedForTake = false;
  else if (whose) meter = true;
  else command = true;
  const now = { command, meter };
  unseen = false;
  return (ok) => {
    if (ok || command !== now.command || meter !== now.meter) return;
    ({ command, meter } = before);
    watch();
  };
}

/** Opens the input for the settings page's meter. */
export async function openInputForMeter<T>(deviceId: string, open: () => Promise<T>): Promise<T> {
  shown = deviceId;
  lastLook = Date.now();
  try {
    return await opensFor.run('meter', open);
  } finally {
    watch();
  }
}

/** The settings page asks for the level, or measures with the input: somebody looks at it. */
export function lookAtInput<T>(read: () => Promise<T>): Promise<T> {
  return look(async () => {
    if (unseen && !command && !meter && !recording()) {
      await openInputForMeter(shown, async () => (await engine()).startInputMonitoring(shown)).catch((err: unknown) => {
        console.warn('[InputUse] the input could not be opened again for its level:', err);
      });
    }
    return read();
  });
}

/** The Recorder's panel asks for the level: an open input stays open, a closed one stays closed until Record. */
export async function look<T>(read: () => Promise<T>): Promise<T> {
  looking++;
  try {
    return await read();
  } finally {
    looking--;
    lastLook = Date.now();
    watch();
  }
}

/** Whether the engine's takes say where the scene began in them: the take may then start before its scene. */
async function takeFirst(): Promise<{ takeFirst?: true }> {
  try {
    return await (await engine()).tellsDeckStart() ? { takeFirst: true } : {};
  } catch {
    return {};
  }
}

/** Opens the input for a take whose scene starts only when it runs. It is the take's from here on, until giveBackInput. */
export async function openInputForTake(deviceId: string, active: () => Promise<boolean>): Promise<RecordingInputReady> {
  if (recording()) return { active: false, reason: 'A recording is already running.' };
  forget();
  held = setTimeout(giveBackInput, HELD_FOR_MS);
  held.unref?.();
  const until = Date.now() + OPENS_WITHIN_MS, order = takeFirst();
  let late: ReturnType<typeof setTimeout> | undefined;
  const refused = (reason: string): RecordingInputReady => { giveBackInput(); return { active: false, reason }; };
  try {
    const open = await active();
    // Also when it is open: that may be another device. The engine opens the same one only once.
    const opening = opensFor.run('take', async () => (await engine()).startInputMonitoring(deviceId)).then((answer) => {
      if (answer.ok && !open) openedForTake = true;
      // It came after all, and the take it was for is given up.
      if (held === null) giveBackInput();
      return answer;
    });
    const answer = await Promise.race([opening, new Promise<null>((done) => { late = setTimeout(() => done(null), OPENS_WITHIN_MS); })]);
    if (answer && !answer.ok) return refused(answer.error ?? NOT_OPEN);
    while (answer && Date.now() < until) {
      if (await active()) return { active: true, ...await order };
      await new Promise((done) => { setTimeout(done, 20); });
    }
    return refused(NOT_OPEN);
  } catch (err) {
    giveBackInput();
    throw err;
  } finally {
    clearTimeout(late);
  }
}

function forget(): void {
  if (held !== null) clearTimeout(held);
  held = null;
  openedForTake = false;
}

/** The prepared take does not start: an input that was opened for it alone is closed at once. False when none was prepared. */
export function giveBackInput(): boolean {
  const prepared = held !== null, close = openedForTake;
  forget();
  if (close && !command && !meter && !recording()) {
    meter = true;
    void closeInput(true);
  } else watch();
  return prepared;
}

/** Nobody but a meter has the input. */
const onlyForMeter = (): boolean => meter && !command && held === null && !recording();

function watch(): void {
  if (timer !== null || !onlyForMeter()) return;
  timer = setTimeout(() => {
    timer = null;
    if (looking === 0 && Date.now() - lastLook >= CLOSES_AFTER_MS && onlyForMeter()) void closeInput();
    else watch();
  }, CLOSES_AFTER_MS / 4);
  timer.unref?.();
}

/** `now`: also while its level is shown, as it was closed before. */
async function closeInput(now = false): Promise<void> {
  try {
    const client = await engine();
    // Somebody may have looked, recorded or asked by a command meanwhile.
    if (!onlyForMeter() || (looking > 0 && !now)) return watch();
    const { ok, error } = await client.stopInputMonitoring();
    if (!ok) throw new Error(error);
    unseen = !now && !meter && !command;
  } catch (err) {
    console.warn('[InputUse] the input that nobody looks at could not be closed:', err);
    lastLook = Date.now();
    watch();
  }
}

/** Tests only. */
export function __resetInputUseForTesting(): void {
  if (timer !== null) clearTimeout(timer);
  forget();
  command = false; meter = false; shown = ''; unseen = false; lastLook = 0; looking = 0; timer = null; takes = null;
}
