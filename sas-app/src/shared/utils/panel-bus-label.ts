/**
 * S-208 / S-210: a panel bus as people read it — "its Drum bus" — from the panel's plugin id
 * ("@signalsandsorcery/drum-generator" → "Drum", "@signalsandsorcery/loops" → "Loops").
 */
export function panelBusLabel(pluginId: string | null | undefined): string {
  const base = (pluginId ?? '').split('/').pop() ?? '';
  const word = base.replace(/-generator$/, '').replace(/[-_]+/g, ' ').trim();
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : 'panel';
}

/** The plugin id of a busKey (`${sceneId}|${pluginId}`), or null. */
export function pluginIdOfBusKey(busKey: string | null | undefined): string | null {
  const at = (busKey ?? '').indexOf('|');
  return at >= 0 ? (busKey as string).slice(at + 1) : null;
}
