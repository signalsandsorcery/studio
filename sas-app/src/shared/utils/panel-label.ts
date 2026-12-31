/** `@signalsandsorcery/drum-generator` → "Drum Generator" (the fallback panel label). */
export function panelLabelFromId(pluginId: string): string {
  const base = pluginId.split('/').pop() ?? pluginId;
  return base
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** The S&S panels' display names (stems are named after their panel). */
const KNOWN_PANELS: Record<string, string> = {
  '@signalsandsorcery/drum-generator': 'Drums',
  '@signalsandsorcery/bass-generator': 'Bass',
  '@signalsandsorcery/pad-generator': 'Pads',
  '@signalsandsorcery/synth-generator': 'Synths',
  '@signalsandsorcery/arp-generator': 'Arps',
  '@signalsandsorcery/ensemble-generator': 'Ensemble',
  '@signalsandsorcery/instrument-generator': 'Instruments',
  '@signalsandsorcery/loops': 'Loops',
  '@signalsandsorcery/prompt2audio': 'Prompt to Audio',
  '@signalsandsorcery/stems': 'Stems',
  '@signalsandsorcery/mix-assets': 'Mix Assets',
  '@signalsandsorcery/recorder': 'Recordings',
  '@signalsandsorcery/text2voice-generator': 'Voice',
  '@signalsandsorcery/synthv-generator': 'Vocals',
  '@signalsandsorcery/freesound': 'Freesound',
};

/** A panel's name as the musician knows it. */
export const panelLabel = (pluginId: string): string => KNOWN_PANELS[pluginId] ?? panelLabelFromId(pluginId);
