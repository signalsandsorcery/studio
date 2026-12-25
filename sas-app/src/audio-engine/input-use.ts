/**
 * Who has the engine's input open, each on its own:
 * - a take, from its start to its answered stop;
 * - a command (`input_monitoring_start`), until a command closes the input;
 * - whoever shows its level. The settings page opens the input for that. The Recorder's panel opens nothing for its meter,
 *   but once a take has opened the input it stays open for the next one while the panel is seen.
 * It is closed two seconds after the last look, when neither of the others has it: the page or panel left by whatever way,
 * the window hidden, closed or gone. Studio in a browser has the same rule: asking for the level keeps the microphone open.
 */
import { AsyncLocalStorage } from 'async_hooks';

export const CLOSES_AFTER_MS = 2000;

let command = false;
let meter = false;
/** The input the settings page opened, and that it was closed because nobody looked: its next look opens it again. */
let shown = '';
let unseen = false;
let lastLook = 0;
let looking = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
const forMeter = new AsyncLocalStorage<true>();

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
  const before = { command, meter };
  if (!opens) command = meter = false;
  else if (forMeter.getStore()) meter = true;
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
    return await forMeter.run(true, open);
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

/** Nobody but a meter has the input. */
const onlyForMeter = (): boolean => meter && !command && !recording();

function watch(): void {
  if (timer !== null || !onlyForMeter()) return;
  timer = setTimeout(() => {
    timer = null;
    if (looking === 0 && Date.now() - lastLook >= CLOSES_AFTER_MS && onlyForMeter()) void close();
    else watch();
  }, CLOSES_AFTER_MS / 4);
  timer.unref?.();
}

async function close(): Promise<void> {
  try {
    const client = await engine();
    // Somebody may have looked, recorded or asked by a command meanwhile.
    if (!onlyForMeter() || looking > 0) return watch();
    const { ok, error } = await client.stopInputMonitoring();
    if (!ok) throw new Error(error);
    unseen = !meter && !command;
  } catch (err) {
    console.warn('[InputUse] the input that nobody looks at could not be closed:', err);
    lastLook = Date.now();
    watch();
  }
}

/** Tests only. */
export function __resetInputUseForTesting(): void {
  if (timer !== null) clearTimeout(timer);
  command = false; meter = false; shown = ''; unseen = false; lastLook = 0; looking = 0; timer = null; takes = null;
}
