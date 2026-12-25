/** A panel's host was asked for and there is none: the app still starts, or the panel is switched off. Known by its class: the words may change. */
export class PanelNotActiveError extends Error {
  constructor(pluginId: string) {
    // The Animate panel's window has only these words, because an error loses its class on the way there.
    super(`No active PluginHost for plugin "${pluginId}"`);
    this.name = 'PanelNotActiveError';
  }
}
