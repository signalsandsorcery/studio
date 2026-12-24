// A panel bus's effect chain on Web: the built-in Web Audio effects, in order, saved with the scene.
// Every function here is pure: it takes a chain and returns a new one, or null when there is no such effect.
//
// A song can come from a newer version, with a Web effect this one does not have. Such an effect is kept in the
// chain, with its values as they came, and is not played: the song goes back to the newer version unharmed. Nothing in
// the chain says what this version thinks of an effect; `webFxSpec` knows which ones it has.

export interface PanelFx {
  pluginId: string;
  enabled: boolean;
  params: Record<string, number>;
}

export interface FxParam {
  key: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  initial: number;
}

export interface WebFxSpec {
  pluginId: string;
  name: string;
  category: string;
  params: readonly FxParam[];
}

const param = (key: string, label: string, unit: string, min: number, max: number, step: number, initial: number): FxParam =>
  ({ key, label, unit, min, max, step, initial });

export const WEB_FX: readonly WebFxSpec[] = [
  {
    pluginId: 'web-eq-3band', name: '3-Band EQ', category: 'eq',
    params: [
      param('lowGainDb', 'Low', 'dB', -24, 24, 0.5, 0),
      param('midGainDb', 'Mid', 'dB', -24, 24, 0.5, 0),
      param('highGainDb', 'High', 'dB', -24, 24, 0.5, 0),
    ],
  },
  {
    pluginId: 'web-compressor', name: 'Compressor', category: 'dynamics',
    params: [
      param('thresholdDb', 'Threshold', 'dB', -60, 0, 1, -18),
      param('ratio', 'Ratio', ': 1', 1, 20, 0.5, 4),
      param('attackMs', 'Attack', 'ms', 0, 200, 1, 10),
      param('releaseMs', 'Release', 'ms', 10, 1000, 10, 120),
    ],
  },
  {
    pluginId: 'web-limiter', name: 'Limiter', category: 'dynamics',
    params: [param('ceilingDb', 'Ceiling', 'dB', -24, 0, 0.5, -1), param('releaseMs', 'Release', 'ms', 10, 1000, 10, 60)],
  },
  {
    pluginId: 'web-reverb', name: 'Reverb', category: 'reverb',
    params: [param('mix', 'Mix', '', 0, 1, 0.01, 0.15), param('decaySec', 'Decay', 's', 0.1, 8, 0.1, 1.4)],
  },
];

/** More than anyone chains by hand; a damaged or hostile file cannot ask for thousands of nodes. */
export const MAX_PANEL_FX = 16;

export const webFxSpec = (pluginId: unknown): WebFxSpec | undefined => WEB_FX.find((fx) => fx.pluginId === pluginId);

const within = (p: FxParam, raw: unknown): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? Math.min(p.max, Math.max(p.min, raw)) : p.initial;

/** What a Web effect of another version may look like. A damaged or hostile file cannot ask for more than this. */
const WEB_FX_ID = /^web-[a-z0-9]+(-[a-z0-9]+){0,7}$/;
const PARAM_KEY = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const MAX_FX_ID = 64;
const MAX_UNKNOWN_PARAMS = 32;

/** An effect with a Web effect's name that this version does not have, with the numbers it came with. */
function toUnknownFx(o: Record<string, unknown>, given: Record<string, unknown>): PanelFx | null {
  const { pluginId } = o;
  if (typeof pluginId !== 'string' || pluginId.length > MAX_FX_ID || !WEB_FX_ID.test(pluginId)) return null;
  const kept = Object.entries(given)
    .filter((entry): entry is [string, number] => PARAM_KEY.test(entry[0]) && typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .slice(0, MAX_UNKNOWN_PARAMS);
  return { pluginId, enabled: o.enabled !== false, params: Object.fromEntries(kept) };
}

function toPanelFx(raw: unknown): PanelFx | null {
  if (raw === null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const given = o.params !== null && typeof o.params === 'object' ? (o.params as Record<string, unknown>) : {};
  const spec = webFxSpec(o.pluginId);
  if (!spec) return toUnknownFx(o, given);
  return {
    pluginId: spec.pluginId,
    enabled: o.enabled !== false,
    params: Object.fromEntries(spec.params.map((p) => [p.key, within(p, given[p.key])])),
  };
}

/** A stored or incoming chain, made safe. What is no Web effect is left out; one of another version is kept. */
export function toPanelFxChain(raw: unknown): PanelFx[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_PANEL_FX).map(toPanelFx).filter((fx): fx is PanelFx => fx !== null);
}

const at = (chain: readonly PanelFx[], index: unknown): index is number =>
  typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < chain.length;

/** Only an effect this version has can be added. */
export function addPanelFx(chain: readonly PanelFx[], pluginId: unknown): PanelFx[] | null {
  const fx = webFxSpec(pluginId) ? toPanelFx({ pluginId }) : null;
  return fx && chain.length < MAX_PANEL_FX ? [...chain, fx] : null;
}

export function removePanelFx(chain: readonly PanelFx[], index: unknown): PanelFx[] | null {
  return at(chain, index) ? chain.filter((_, i) => i !== index) : null;
}

export function enablePanelFx(chain: readonly PanelFx[], index: unknown, enabled: boolean): PanelFx[] | null {
  return at(chain, index) ? chain.map((fx, i) => (i === index ? { ...fx, enabled } : fx)) : null;
}

/** The effect lands at `to`, as on Desktop. */
export function movePanelFx(chain: readonly PanelFx[], from: unknown, to: unknown): PanelFx[] | null {
  if (!at(chain, from) || !at(chain, to)) return null;
  const next = chain.filter((_, i) => i !== from);
  next.splice(to, 0, chain[from]);
  return next;
}

export function setPanelFxParam(chain: readonly PanelFx[], index: unknown, key: unknown, value: unknown): PanelFx[] | null {
  if (!at(chain, index) || typeof value !== 'number' || !Number.isFinite(value)) return null;
  const p = webFxSpec(chain[index].pluginId)?.params.find((one) => one.key === key);
  if (!p) return null;
  return chain.map((fx, i) => (i === index ? { ...fx, params: { ...fx.params, [p.key]: within(p, value) } } : fx));
}

/** One effect's knobs as an agent lists them: `index` is the one to set, `value` and the range are in `unit`. */
export const panelFxParams = (fx: PanelFx): { index: number; name: string; value: number; min: number; max: number; unit: string }[] =>
  (webFxSpec(fx.pluginId)?.params ?? []).map(({ key, label, min, max, unit }, index) => ({ index, name: label, value: fx.params[key], min, max, unit }));

/** What a list says of an effect this version does not have. */
export const FX_NOT_AVAILABLE = 'not available in this version';

/**
 * The chain as a panel and an agent list it. An effect this version does not have is named by its id, and its name
 * says that it is not available: a panel shows the name it is given, so it needs to know nothing more.
 */
export const panelFxEntries = (chain: readonly PanelFx[]): { index: number; pluginId: string; name: string; enabled: boolean }[] =>
  chain.map((fx, index) => ({
    index, pluginId: fx.pluginId, name: webFxSpec(fx.pluginId)?.name ?? `${fx.pluginId} (${FX_NOT_AVAILABLE})`, enabled: fx.enabled,
  }));

/** The effects of a chain that sound: those this version has. */
export const playedPanelFx = (chain: readonly PanelFx[]): PanelFx[] => chain.filter((fx) => webFxSpec(fx.pluginId) !== undefined);

/** The effects a panel can add, as its picker lists them. */
export const availableWebFx = (): { pluginId: string; name: string; manufacturer: string; type: 'internal'; category: string }[] =>
  WEB_FX.map(({ pluginId, name, category }) => ({ pluginId, name, manufacturer: 'Built in', type: 'internal', category }));

/** A browser's compressor looks 6 ms ahead, so it delays what passes through it; a limiter here is one too. */
const LOOKAHEAD_SECONDS = 0.006;
export function panelFxLatency(chain: readonly PanelFx[], sampleRate: number): number {
  const one = Math.floor(LOOKAHEAD_SECONDS * sampleRate) / sampleRate;
  return one * chain.filter((fx) => fx.enabled && (fx.pluginId === 'web-compressor' || fx.pluginId === 'web-limiter')).length;
}
