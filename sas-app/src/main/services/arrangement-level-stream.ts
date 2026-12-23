/**
 * Keeps the arrange editor's meter stream on while the editor wants it. The renderer asks once, when arrange mode
 * opens; this remembers the wish, asks again when the engine refused or timed out, and asks again after an engine
 * restart (`projectLoaded`: a fresh engine boots with the stream off).
 */
import { onSharedEngineEvent } from '../../audio-engine/engine-client';
import { StreamRetry } from './stream-retry';

interface Answer {
  ok: boolean;
  errorCode?: string;
}

let wanted = false;
let send: ((enabled: boolean) => Promise<Answer>) | null = null;
let wired = false;
/** Counts the renderer's asks: an answer to an older ask never starts a retry. */
let asks = 0;
const retry = new StreamRetry();

async function assertWanted(ask: number): Promise<void> {
  if (!wanted || !send || ask !== asks) return;
  let answer: Answer = { ok: false };
  try {
    answer = await send(true);
  } catch {
    // tried again below
  }
  settle(answer, ask);
}

function settle(answer: Answer, ask: number): void {
  if (ask !== asks) return;
  // An engine without the stream is not asked again.
  if (answer.ok || !wanted || answer.errorCode === 'METHOD_NOT_FOUND') retry.clear();
  else retry.later((): void => void assertWanted(ask));
}

function wire(): void {
  if (wired) return;
  wired = true;
  onSharedEngineEvent((event): void => {
    if (event.eventName === 'projectLoaded') void assertWanted(asks);
  });
}

/** The renderer's ask, answered with the engine's own answer; a failed "on" is tried again while it is wanted. */
export async function setArrangementLevelStream<T extends Answer>(enabled: boolean, call: (enabled: boolean) => Promise<T>): Promise<T> {
  wire();
  wanted = enabled;
  send = call;
  const ask = ++asks;
  retry.clear();
  try {
    const answer = await call(enabled);
    settle(answer, ask);
    return answer;
  } catch (e) {
    settle({ ok: false }, ask);
    throw e;
  }
}

/** Test-only. */
export function __resetArrangementLevelStreamForTests(): void {
  wanted = false;
  send = null;
  wired = false;
  asks++;
  retry.clear();
}
