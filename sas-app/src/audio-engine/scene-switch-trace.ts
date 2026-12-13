/**
 * S-918 (Steve, 2026-11-25: "can we enhance the logging and rebuild? would that help debug?"): a trace of what the app
 * and the engine say to each other around a scene switch, for a run with his real plugins.
 *
 * OFF by default. On with `SAS_TRACE_SCENE_SWITCH=1` in the app's environment. Each entry is one console line:
 *   `[SceneSwitchTrace] +<ms since the first entry>ms <kind> <text>`
 * kinds: `rpc>` (a request: method + compact params), `rpc<` (its reply: ok or the error code, and latency),
 * `event` (an engine event), `decide` (a scene-switch handler's own decision), `levels` (the panel-bus and scene
 * level streams, one summary a second: `id8:peakDb`).
 *
 * Compact params: ids are shortened to 8 characters, state/blob/data payloads are dropped, long strings and arrays are
 * cut, and the line is at most TRACE_MAX_CHARS. Other streams (meters, pings, scan progress) are never traced.
 * The env is read on every call, so turning it on needs no rebuild (only an app restart with the variable set).
 */

export const SCENE_SWITCH_TRACE_ENV = 'SAS_TRACE_SCENE_SWITCH';
export const TRACE_PREFIX = '[SceneSwitchTrace]';
export const TRACE_MAX_CHARS = 300;

/** RPCs that poll (meters, levels, health): tracing them would bury the switch. */
const QUIET_METHOD = /(meter|levels|ping|health|latency|getstats|logInfo|telemetry)/i;
/** Engine event streams, the same reason. */
const QUIET_EVENT = /(levels|meter|progress|telemetry)/i;
/** Keys whose values are payloads, never traced. */
const PAYLOAD_KEY = /^(state|states|blob|blobs|data|bytes|base64|chunk|content|preset|wav|pcm|samples|notes|doc|document|project)$/i;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_LIKE = /^[0-9a-f]{16,}$/i;

let firstAt: number | null = null;

export function sceneSwitchTraceOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SCENE_SWITCH_TRACE_ENV] === '1';
}

/** Tests only: restart the ms clock. */
export function resetSceneSwitchTraceClock(): void {
  firstAt = null;
  lastLevelAt.clear();
}

function compactValue(v: unknown, depth: number): unknown {
  if (typeof v === 'string') {
    if (UUID_LIKE.test(v) || HEX_LIKE.test(v)) return v.slice(0, 8);
    return v.length > 48 ? `${v.slice(0, 45)}...` : v;
  }
  if (typeof v !== 'object' || v === null) return v;
  if (depth >= 3) return Array.isArray(v) ? `[${v.length}]` : '{...}';
  if (Array.isArray(v)) {
    const head = v.slice(0, 4).map((x) => compactValue(x, depth + 1));
    return v.length > 4 ? [...head, `+${v.length - 4}`] : head;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out[k] = PAYLOAD_KEY.test(k) ? '<payload>' : compactValue(x, depth + 1);
  }
  return out;
}

/** Params (or an event's body) as one short JSON text: ids at 8 characters, no payloads. */
export function compactParams(params: unknown): string {
  if (params === undefined) return '';
  let s: string;
  try {
    s = JSON.stringify(compactValue(params, 0)) ?? '';
  } catch {
    s = '<unserialisable>';
  }
  return s;
}

/** An id at 8 characters (null stays null). */
export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : 'null';
}

function emit(kind: string, text: string, log: (line: string) => void): void {
  const now = Date.now();
  if (firstAt === null) firstAt = now;
  const line = `${TRACE_PREFIX} +${now - firstAt}ms ${kind} ${text}`;
  log(line.length > TRACE_MAX_CHARS ? `${line.slice(0, TRACE_MAX_CHARS - 3)}...` : line);
}

const defaultLog = (line: string): void => console.log(line);

/** A request the app is about to send. */
export function traceRpcSend(method: string, params: unknown, id: number, log: (line: string) => void = defaultLog): void {
  if (!sceneSwitchTraceOn() || QUIET_METHOD.test(method)) return;
  emit('rpc>', `#${id} ${method} ${compactParams(params)}`, log);
}

/** A reply (or a timeout / write failure) and its latency. */
export function traceRpcReply(
  method: string,
  id: number,
  outcome: { ok: true } | { ok: false; code: string | number | undefined; message?: string },
  ms: number,
  log: (line: string) => void = defaultLog
): void {
  if (!sceneSwitchTraceOn() || QUIET_METHOD.test(method)) return;
  const what = outcome.ok ? 'ok' : `error ${String(outcome.code ?? '?')}${outcome.message ? ` ${outcome.message.slice(0, 80)}` : ''}`;
  emit('rpc<', `#${id} ${method} ${what} ${Math.round(ms)}ms`, log);
}

/** An engine event as received. */
export function traceEngineEvent(eventName: string, params: unknown, log: (line: string) => void = defaultLog): void {
  if (!sceneSwitchTraceOn() || QUIET_EVENT.test(eventName)) return;
  emit('event', `${eventName} ${compactParams(params)}`, log);
}

/** How often a level stream is summarised (its events come at ~15 Hz). */
export const LEVEL_SUMMARY_MS = 1000;
const lastLevelAt = new Map<string, number>();
const FIRST_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function streamId(v: unknown): string {
  if (typeof v !== 'string') return '?';
  const m = FIRST_UUID.exec(v);
  return (m ? m[0] : v).slice(0, 8);
}

/**
 * The panel-bus and scene level streams, summarised once a LEVEL_SUMMARY_MS as `id8:peakDb` (the louder side): a bus
 * that goes silent while a switch is queued shows here. Its own quiet rule: other streams are never traced.
 */
export function traceLevelStream(eventName: string, params: unknown, log: (line: string) => void = defaultLog, now: number = Date.now()): void {
  if (!sceneSwitchTraceOn() || (eventName !== 'panelBusLevels' && eventName !== 'sceneLevels')) return;
  const last = lastLevelAt.get(eventName);
  if (last !== undefined && now - last < LEVEL_SUMMARY_MS) return;
  lastLevelAt.set(eventName, now);
  const body = (params ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(body.buses) ? body.buses : Array.isArray(body.scenes) ? body.scenes : [];
  const parts = rows.map((r: unknown) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const l = typeof o.leftDb === 'number' ? o.leftDb : -100;
    const rr = typeof o.rightDb === 'number' ? o.rightDb : -100;
    return `${streamId(o.panelBusId ?? o.sceneId ?? o.busId ?? o.id)}:${Math.round(Math.max(l, rr))}`;
  });
  emit('levels', `${eventName} ${parts.join(' ')}`, log);
}

/** A scene-switch handler's decision, in words (ids through shortId). */
export function traceSceneSwitchDecision(text: string, log: (line: string) => void = defaultLog): void {
  if (!sceneSwitchTraceOn()) return;
  emit('decide', text, log);
}
