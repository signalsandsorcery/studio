/** The panels as agents name them, for Desktop's tools and Web's. */

/** Panel name → generator plugin id. */
export const PANEL_PLUGIN_IDS: Readonly<Record<string, string>> = {
  drums: '@signalsandsorcery/drum-generator',
  instruments: '@signalsandsorcery/instrument-generator',
  synths: '@signalsandsorcery/synth-generator',
  bass: '@signalsandsorcery/bass-generator',
  ensemble: '@signalsandsorcery/ensemble-generator',
  arps: '@signalsandsorcery/arp-generator',
  pads: '@signalsandsorcery/pad-generator',
  // The loops panel's bus sums every loop (sample) track in the scene.
  loops: '@signalsandsorcery/loops',
};

/** Singular/casual forms agents actually type. */
const PANEL_ALIASES: Readonly<Record<string, string>> = {
  drum: 'drums',
  kit: 'drums',
  instrument: 'instruments',
  keys: 'instruments',
  synth: 'synths',
  lead: 'synths',
  ensembles: 'ensemble',
  arp: 'arps',
  arpeggiator: 'arps',
  pad: 'pads',
  loop: 'loops',
  samples: 'loops',
  sample: 'loops',
};

/** The panel a word names, or null. A raw plugin id (`@scope/...`) passes through, so a new panel needs no entry here. */
export function panelNamed(raw: unknown): { panel: string; pluginId: string } | null {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text.startsWith('@')) return { panel: text, pluginId: String(raw).trim() };
  const panel = Object.hasOwn(PANEL_PLUGIN_IDS, text) ? text : Object.hasOwn(PANEL_ALIASES, text) ? PANEL_ALIASES[text] : undefined;
  return panel === undefined ? null : { panel, pluginId: PANEL_PLUGIN_IDS[panel] };
}
