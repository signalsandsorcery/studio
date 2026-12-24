import type { PluginManifest } from './types/plugin-sdk.types';

/** The host part of every address: a browser reads the first part as a host, and would drop the @ of a scoped id and its capitals. */
export const PANEL_HOST = 'plugins/';
/** On the address of a `main` file: the page wants it as a panel, for this plugin id. */
export const PANEL_OF = '?panelOf=';

/** Where the page gets an installed plugin's panel: its renderer bundle, or else its main file. */
export function panelUrl({ id, main, renderer }: Pick<PluginManifest, 'id' | 'main' | 'renderer'>): string {
  const file = (renderer ?? main).replace(/^\.\//, '');
  return `sas-plugin://${PANEL_HOST}${encodeURI(`${id}/${file}`)}${renderer ? '' : `${PANEL_OF}${encodeURIComponent(id)}`}`;
}
