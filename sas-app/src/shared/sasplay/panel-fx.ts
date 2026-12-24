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
  /** A choice, not an amount: the name of each whole number from `min` to `max`. */
  choices?: readonly string[];
  /** A slider gives equal room to each doubling: for a frequency. */
  scale?: 'log';
}

export interface WebFxSpec {
  pluginId: string;
  name: string;
  category: string;
  params: readonly FxParam[];
  /**
   * For an effect that the rack plays (public/fx-rack): the rack's number for it. Its `params` are then the rack's
   * knobs in the rack's order, each with the rack's range and start, in the rack's unit.
   */
  rack?: number;
}

const param = (key: string, label: string, unit: string, min: number, max: number, step: number, initial: number): FxParam =>
  ({ key, label, unit, min, max, step, initial });
const choice = (key: string, label: string, choices: readonly string[]): FxParam =>
  ({ key, label, unit: '', min: 0, max: choices.length - 1, step: 1, initial: 0, choices });
const hertz = (key: string, label: string, min: number, max: number, initial: number): FxParam =>
  ({ key, label, unit: 'Hz', min, max, step: 1, initial, scale: 'log' });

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
  // The five below are played by the rack. Their numbers are new and not yet judged by ear.
  {
    pluginId: 'web-delay', name: 'Delay', category: 'delay', rack: 0,
    params: [
      param('timeMs', 'Time', 'ms', 1, 3000, 1, 375),
      param('feedback', 'Feedback', '', 0, 0.95, 0.01, 0.35),
      param('damping', 'Damping', '', 0, 0.99, 0.01, 0.2),
      param('mix', 'Mix', '', 0, 1, 0.01, 0.3),
      choice('pingPong', 'Ping-pong', ['Off', 'On']),
    ],
  },
  {
    pluginId: 'web-chorus', name: 'Chorus', category: 'modulation', rack: 1,
    params: [
      param('rateHz', 'Rate', 'Hz', 0.01, 20, 0.01, 0.8),
      param('depth', 'Depth', '', 0, 1, 0.01, 0.5),
      param('width', 'Width', '', 0, 1, 0.01, 1),
      param('mix', 'Mix', '', 0, 1, 0.01, 0.5),
    ],
  },
  {
    pluginId: 'web-filter', name: 'Filter', category: 'filter', rack: 2,
    params: [
      choice('type', 'Type', ['Low pass', 'Band pass', 'High pass']),
      hertz('cutoffHz', 'Cutoff', 20, 20000, 1000),
      param('resonance', 'Resonance', 'Q', 0.5, 20, 0.01, Math.SQRT1_2),
      param('sweepOctaves', 'Sweep', 'oct', 0, 4, 0.01, 0),
      param('rateHz', 'Rate', 'Hz', 0.01, 20, 0.01, 1),
    ],
  },
  {
    pluginId: 'web-drive', name: 'Drive', category: 'distortion', rack: 3,
    params: [
      param('driveDb', 'Drive', 'dB', 0, 60, 0.5, 24),
      hertz('toneHz', 'Tone', 200, 20000, 5000),
      param('levelDb', 'Level', 'dB', -60, 12, 0.5, -12),
      param('mix', 'Mix', '', 0, 1, 0.01, 1),
    ],
  },
  {
    pluginId: 'web-tremolo', name: 'Tremolo', category: 'modulation', rack: 4,
    params: [
      param('rateHz', 'Rate', 'Hz', 0.01, 20, 0.01, 5),
      param('depth', 'Depth', '', 0, 1, 0.01, 0.5),
      choice('shape', 'Shape', ['Sine', 'Triangle', 'Square']),
      param('pan', 'Pan', '', 0, 1, 0.01, 0),
    ],
  },
];

/** More than anyone chains by hand; a damaged or hostile file cannot ask for thousands of nodes. */
export const MAX_PANEL_FX = 16;

export const webFxSpec = (pluginId: unknown): WebFxSpec | undefined => WEB_FX.find((fx) => fx.pluginId === pluginId);

const within = (p: FxParam, raw: unknown): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return p.initial;
  const held = Math.min(p.max, Math.max(p.min, raw));
  return p.choices ? Math.round(held) : held;
};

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

/**
 * One effect's knobs as an agent lists them: `index` is the one to set, `value` and the range are in `unit`. For a
 * choice the unit names what each number is, as in "0 Low pass, 1 Band pass, 2 High pass".
 */
export const panelFxParams = (fx: PanelFx): { index: number; name: string; value: number; min: number; max: number; unit: string }[] =>
  (webFxSpec(fx.pluginId)?.params ?? []).map(({ key, label, min, max, unit, choices }, index) => ({
    index, name: label, value: fx.params[key], min, max, unit: choices ? choices.map((name, number) => `${number} ${name}`).join(', ') : unit,
  }));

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

/** One effect as the rack takes it: its kind, whether it is switched off, and a value for each knob in the rack's order. */
export interface RackFx { kind: number; bypass: boolean; values: number[] }

/** The effect for the rack, or null for one that Web Audio's own nodes play, or that this version does not have. */
export function toRackFx(fx: PanelFx): RackFx | null {
  const spec = webFxSpec(fx.pluginId);
  if (spec?.rack === undefined) return null;
  return { kind: spec.rack, bypass: !fx.enabled, values: spec.params.map((p) => within(p, fx.params[p.key])) };
}

/** The effects a panel can add, as its picker lists them. */
export const availableWebFx = (): { pluginId: string; name: string; manufacturer: string; type: 'internal'; category: string }[] =>
  WEB_FX.map(({ pluginId, name, category }) => ({ pluginId, name, manufacturer: 'Built in', type: 'internal', category }));

/** A browser's compressor looks 6 ms ahead, so it delays what passes through it; a limiter here is one too. */
const LOOKAHEAD_SECONDS = 0.006;
export function panelFxLatency(chain: readonly PanelFx[], sampleRate: number): number {
  const one = Math.floor(LOOKAHEAD_SECONDS * sampleRate) / sampleRate;
  return one * chain.filter((fx) => fx.enabled && (fx.pluginId === 'web-compressor' || fx.pluginId === 'web-limiter')).length;
}
