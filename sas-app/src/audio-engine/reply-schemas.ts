/**
 * S-468 H1 (L5 doc 12 §3.1): the engine client checks the SHAPE of a successful reply.
 *
 * Until now success was `{ ok: true, data: response.result as T }`: an ok reply in an unexpected
 * shape was silently wrong downstream (audit §3 "shape traps"): a scan entry with no manufacturer
 * emptied the scan cache, scene.info ids that are not strings made scene delete leave ghosts, a
 * render with no peakDb froze silence. Each check here names only the fields the app actually
 * reads, accepts extra fields (passthrough), and was checked against the C++ reply builder it
 * mirrors (file:line in sas-audio-engine/src), so every reply the shipped engine sends passes.
 *
 * Two kinds of check:
 *  - a READ that does not fit fails the call with errorCode REPLY_SHAPE (`details: {method, path}`),
 *    so the caller takes its normal failure path instead of acting on a wrong value;
 *  - a MUTATION's reply is normalised where the meaning is unambiguous, never failed on its own: the
 *    engine already applied it, and a "failed" load is re-issued by its caller (double load).
 *  - a LIST normalises entry by entry: one bad entry is dropped (logged), not the whole list.
 *
 * A mismatch is logged once per method per process ({@link noteReplyShapeMismatch}).
 */
import { z } from 'zod';

export const REPLY_SHAPE = 'REPLY_SHAPE';

export type ReplyCheckResult =
  | { ok: true; data: unknown; dropped?: string[] }
  | { ok: false; path: string; message: string };

export type ReplyCheck = (data: unknown) => ReplyCheckResult;

function issuePath(error: z.ZodError): { path: string; message: string } {
  const first = error.issues[0];
  return { path: first ? first.path.join('.') : '', message: first ? first.message : 'invalid reply' };
}

/** A validation-only check: the reply passes through unchanged (no copy) when it fits. */
function validate(schema: z.ZodTypeAny): ReplyCheck {
  return (data: unknown): ReplyCheckResult => {
    const r = schema.safeParse(data);
    return r.success ? { ok: true, data } : { ok: false, ...issuePath(r.error) };
  };
}

/** An array reply whose entries are checked one by one: a bad entry is dropped, the rest kept. */
function arrayOf(entry: (e: unknown, i: number) => { keep: unknown } | { drop: string }): ReplyCheck {
  return (data: unknown): ReplyCheckResult => {
    if (!Array.isArray(data)) return { ok: false, path: '', message: `expected an array, got ${describe(data)}` };
    const kept: unknown[] = [];
    const dropped: string[] = [];
    data.forEach((e: unknown, i: number) => {
      const r = entry(e, i);
      if ('keep' in r) kept.push(r.keep);
      else dropped.push(r.drop);
    });
    return dropped.length > 0 ? { ok: true, data: kept, dropped } : { ok: true, data };
  };
}

function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  return typeof v;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * plugin.scan: a bare array of PluginDescriptor.toJson() (IPCServer.cpp:2012-2021,
 * PluginManager.h PluginDescriptor::toJson: pluginId, name, manufacturer, type, … all always set).
 * The scan cache lower-cases name/manufacturer/type (plugin-scan-cache.ts): an entry without a
 * string pluginId/name/type is dropped; a missing manufacturer becomes ''.
 */
const pluginScan: ReplyCheck = arrayOf((e: unknown, i: number) => {
  if (!isObj(e) || !isStr(e.pluginId) || !isStr(e.name) || !isStr(e.type)) {
    return { drop: `[${i}] needs string pluginId, name and type` };
  }
  return { keep: isStr(e.manufacturer) ? e : { ...e, manufacturer: '' } };
});

/**
 * plugin.list: a bare array of PluginInfo.toJson() (IPCServer.cpp:2164-2176, PluginManager.h
 * PluginInfo::toJson: index, name, type, pluginId, enabled, hasState always; identifier and
 * dormant only when set). `type === 'internal'` decides built-in vs external, `index` addresses
 * the slot. A list that cannot be read must FAIL, never shrink: a dropped entry would read as
 * "that plugin is gone" (unfreeze re-enables, refresh deletes its saved bytes).
 */
const pluginList: ReplyCheck = validate(
  z.array(
    z
      .object({
        index: z.number(),
        name: z.string(),
        type: z.string(),
        enabled: z.boolean().optional(),
        hasState: z.boolean().optional(),
        dormant: z.boolean().optional(),
      })
      .passthrough()
  )
);

/**
 * scene.info: SceneInfo::toJson (IPCServer.cpp:2976-2987, SceneManager.h:35-46): id, name, muted,
 * solo, trackIds (std::vector<std::string>). Ids must be strings: numeric ids miss every
 * `includes`, so scene delete removed no tracks (audit row 5). Numbers are normalised to strings.
 */
const sceneInfo: ReplyCheck = (data: unknown): ReplyCheckResult => {
  if (!isObj(data)) return { ok: false, path: '', message: `expected an object, got ${describe(data)}` };
  const ids = data.trackIds;
  if (!Array.isArray(ids)) return { ok: false, path: 'trackIds', message: 'expected an array of track ids' };
  if (ids.every(isStr)) return { ok: true, data };
  const bad = ids.findIndex((t: unknown) => !isStr(t) && !isNum(t));
  if (bad >= 0) return { ok: false, path: `trackIds.${bad}`, message: 'expected a string track id' };
  return { ok: true, data: { ...data, trackIds: ids.map((t: unknown) => String(t)) } };
};

/**
 * plugin.load (a mutation): the bare inserted index (IPCServer.cpp:2098-2120 `return fxIndex`).
 * Callers use `data` as a number (engine-load.ts, the frozen-track guard in plugin.ts). An
 * `{index}` object is normalised; anything else fails with REPLY_SHAPE.
 */
const pluginLoad: ReplyCheck = (data: unknown): ReplyCheckResult => {
  if (isNum(data)) return { ok: true, data };
  if (isObj(data) && isNum(data.index)) return { ok: true, data: data.index };
  return { ok: false, path: '', message: `expected the inserted plugin index, got ${describe(data)}` };
};

/**
 * panelBus.loadFx (a mutation): `{index}` (IPCServer_PanelBusMethods.cpp:152-165). A bare number is
 * normalised to `{index}`.
 */
const panelBusLoadFx: ReplyCheck = (data: unknown): ReplyCheckResult => {
  if (isObj(data) && isNum(data.index)) return { ok: true, data };
  if (isNum(data)) return { ok: true, data: { index: data } };
  return { ok: false, path: 'index', message: `expected {index}, got ${describe(data)}` };
};

/**
 * scene.renderOnly: RenderResult::toJson (IPCServer.cpp:3155-3172, SceneRenderer.h:84-104). Always
 * carries success, peakDb (floored at -100, never NaN) and durationSeconds. A successful render
 * must carry both numbers: the freeze silence check reads peakDb (audit row 9), export reads
 * durationSeconds. A failed render (success:false) is passed through for its caller.
 */
const sceneRenderOnly: ReplyCheck = validate(
  z.union([
    z.object({ success: z.literal(true), peakDb: z.number(), durationSeconds: z.number() }).passthrough(),
    z.object({ success: z.literal(false) }).passthrough(),
  ])
);

/** audio.listDevices: `{devices:[{id,name,isDefault,isEnabled}]}` (IPCServer.cpp:3758-3788). */
const audioListDevices: ReplyCheck = validate(
  z.object({ devices: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()) }).passthrough()
);

/**
 * plugin.getStateDigests: `{algorithm, tracks:[{trackId, plugins:[{index, …}]} | {trackId, error}]}`
 * (IPCServer.cpp:2656-2663, PluginManager.cpp:2982-3095). Readers index `data.tracks`.
 */
const pluginGetStateDigests: ReplyCheck = validate(
  z
    .object({
      tracks: z.array(
        z
          .object({
            trackId: z.union([z.string(), z.number()]),
            plugins: z.array(z.object({ index: z.number() }).passthrough()).optional(),
          })
          .passthrough()
      ),
    })
    .passthrough()
);

/** transport.getPosition: a bare number of seconds (IPCServer.cpp:1543-1545). */
const transportGetPosition: ReplyCheck = validate(z.number());

/**
 * scene.getVolume: `{volumeDb}` (IPCServer.cpp:3099-3105). Readers do `data?.volumeDb ?? 0`, so any
 * other shape silently read as 0 dB.
 */
const sceneGetVolume: ReplyCheck = validate(z.object({ volumeDb: z.number() }).passthrough());

/** Method → reply check. A method not listed here is passed through unchecked (as before). */
export const REPLY_CHECKS: ReadonlyMap<string, ReplyCheck> = new Map<string, ReplyCheck>([
  ['plugin.scan', pluginScan],
  ['plugin.list', pluginList],
  ['scene.info', sceneInfo],
  ['plugin.load', pluginLoad],
  ['panelBus.loadFx', panelBusLoadFx],
  ['scene.renderOnly', sceneRenderOnly],
  ['audio.listDevices', audioListDevices],
  ['plugin.getStateDigests', pluginGetStateDigests],
  ['transport.getPosition', transportGetPosition],
  ['scene.getVolume', sceneGetVolume],
]);

const loggedMismatch = new Set<string>();
const loggedDrops = new Set<string>();

/** Run the method's reply check (none: the reply passes unchanged). */
export function checkReply(method: string, data: unknown): ReplyCheckResult {
  const check = REPLY_CHECKS.get(method);
  if (!check) return { ok: true, data };
  const r = check(data);
  if (!r.ok && !loggedMismatch.has(method)) {
    loggedMismatch.add(method);
    console.error(`[EngineCalls] reply shape ${method}: ${r.path || '(root)'}: ${r.message} (logged once per method)`);
  }
  if (r.ok && r.dropped && r.dropped.length > 0 && !loggedDrops.has(method)) {
    loggedDrops.add(method);
    console.warn(
      `[EngineCalls] reply shape ${method}: dropped ${r.dropped.length} malformed entr${r.dropped.length === 1 ? 'y' : 'ies'} (${r.dropped.slice(0, 3).join('; ')}) (logged once per method)`
    );
  }
  return r;
}

export function __resetReplyShapeLogForTesting(): void {
  loggedMismatch.clear();
  loggedDrops.clear();
}
