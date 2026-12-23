import type { PluginStatus } from './plugin-sdk.types';

/** One panel as Settings and the workstation list it, on Desktop and on Web. */
export interface PluginInfo {
  id: string;
  displayName: string;
  version: string;
  description: string;
  generatorType: string;
  status: PluginStatus;
  enabled: boolean;
  sortOrder: number;
  error?: string;
  builtIn: boolean;
  capabilities: Record<string, unknown>;
  /** URL to load the renderer UMD bundle via sas-plugin:// protocol. Null for built-in plugins. */
  rendererUrl: string | null;
  sourceUrl: string | null;
  installMethod: string;
  /** Manifest meter declaration (SDK 2.50.0). Absent ⇒ 4/4-only. The renderer
   *  chrome uses it to disable panels on unsupported scene meters. */
  supportedTimeSignatures?: string[] | '*';
}
