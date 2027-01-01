/**
 * The panel of a plugin whose manifest names no `renderer` bundle: its `main` file run in the page too, where React and the
 * SDK are the app's own, and what its getUIComponent() returns. That is how the built-in panels are shown.
 * The file comes as a script from sas-plugin:// (main/services/plugin-protocol.ts), wrapped in a call of this function.
 */
import React, { type ComponentType } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import ReactDOM from 'react-dom';
import * as SDK from '@signalsandsorcery/plugin-sdk';
import type { PluginUIProps } from '../../shared/types/plugin-sdk.types';
import { pluginFromModule } from '../../shared/utils/plugin-from-module';
import { sanitizePluginId } from './plugin-component-loader';

const GIVEN: Record<string, unknown> = { react: React, 'react/jsx-runtime': jsxRuntime, 'react-dom': ReactDOM, '@signalsandsorcery/plugin-sdk': SDK };

type Main = (module: { exports: Record<string, unknown> }, exports: Record<string, unknown>, require: (name: string) => unknown) => void;

export function panelFromMain(pluginId: string, main: Main): void {
  let Panel: ComponentType<PluginUIProps>;
  try {
    const module = { exports: {} as Record<string, unknown> };
    main(module, module.exports, (name) => {
      if (name in GIVEN) return GIVEN[name];
      throw Error(`it needs "${name}", which a panel can't load. Bundle it, or name a "renderer" file in plugin.json.`);
    });
    // As in the main process, where import() gives `module.exports` itself as the default, too.
    const component = pluginFromModule({ default: module.exports, ...module.exports })?.getUIComponent();
    if (typeof component !== 'function' && typeof component !== 'object') throw Error('getUIComponent() returns no component.');
    Panel = component as ComponentType<PluginUIProps>;
  } catch (error) {
    const why = `This panel can't be shown: ${error instanceof Error ? error.message : String(error)}`;
    Panel = function NotShown() { return React.createElement('p', { className: 'p-3 text-xs text-sas-danger', 'data-testid': 'panel-not-shown' }, why); };
  }
  (globalThis as unknown as Record<string, unknown>)[`SASPlugin_${sanitizePluginId(pluginId)}`] = { Panel };
}
