// A panel bus's effect chain on Web: the built-in Web Audio effects, in order, saved with the scene.
// Every function here is pure: it takes a chain and returns a new one, or null when there is no such effect.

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

function toPanelFx(raw: unknown): PanelFx | null {
  if (raw === null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const spec = webFxSpec(o.pluginId);
  if (!spec) return null;
  const given = o.params !== null && typeof o.params === 'object' ? (o.params as Record<string, unknown>) : {};
  return {
    pluginId: spec.pluginId,
    enabled: o.enabled !== false,
    params: Object.fromEntries(spec.params.map((p) => [p.key, within(p, given[p.key])])),
  };
}

/** A stored or incoming chain, made safe. What is no Web effect is left out. */
export function toPanelFxChain(raw: unknown): PanelFx[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_PANEL_FX).map(toPanelFx).filter((fx): fx is PanelFx => fx !== null);
}

const at = (chain: readonly PanelFx[], index: unknown): index is number =>
  typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < chain.length;

export function addPanelFx(chain: readonly PanelFx[], pluginId: unknown): PanelFx[] | null {
  const fx = toPanelFx({ pluginId });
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

/** The chain as a panel lists it. */
export const panelFxEntries = (chain: readonly PanelFx[]): { index: number; pluginId: string; name: string; enabled: boolean }[] =>
  chain.map((fx, index) => ({ index, pluginId: fx.pluginId, name: webFxSpec(fx.pluginId)?.name ?? fx.pluginId, enabled: fx.enabled }));

/** The effects a panel can add, as its picker lists them. */
export const availableWebFx = (): { pluginId: string; name: string; manufacturer: string; type: 'internal'; category: string }[] =>
  WEB_FX.map(({ pluginId, name, category }) => ({ pluginId, name, manufacturer: 'Built in', type: 'internal', category }));

/** A browser's compressor looks 6 ms ahead, so it delays what passes through it; a limiter here is one too. */
const LOOKAHEAD_SECONDS = 0.006;
export function panelFxLatency(chain: readonly PanelFx[], sampleRate: number): number {
  const one = Math.floor(LOOKAHEAD_SECONDS * sampleRate) / sampleRate;
  return one * chain.filter((fx) => fx.enabled && (fx.pluginId === 'web-compressor' || fx.pluginId === 'web-limiter')).length;
}
