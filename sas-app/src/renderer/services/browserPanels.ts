/**
 * The panels Web Studio has, as Settings and the workstation list them: which are on, and in what order. The choice is this
 * browser's, not the project's, as on Desktop. Left out are the panels whose work Web has not built (Mix Assets, Stems,
 * Chat, Text2Voice, Freesound): a switch for them would open a panel that cannot do anything.
 */
import animate from '../../../../sas-animate-plugin/plugin.json';
import arps from '../../../../sas-arpeggiator-plugin/plugin.json';
import bass from '../../../../sas-bass-plugin/plugin.json';
import drums from '../../../../sas-drum-plugin/plugin.json';
import ensemble from '../../../../sas-ensemble-plugin/plugin.json';
import instruments from '../../../../sas-instrument-plugin/plugin.json';
import loops from '../../../../sas-loops-plugin/plugin.json';
import pads from '../../../../sas-pad-plugin/plugin.json';
import recorder from '../../../../sas-recorder/plugin.json';
import synths from '../../../../sas-synth-plugin/plugin.json';
import type { PluginInfo } from '../../shared/types/plugin-info.types';
import { storageErrorWords } from './browserStoredRecords';

interface Manifest {
  id: string; displayName: string; version: string; description: string; generatorType: string;
  capabilities?: Record<string, unknown>; supportedTimeSignatures?: unknown;
}
/** In the order and with the defaults of src/plugins/index.ts: Animate and the Recorder are off until someone turns them on. */
const PANELS: ReadonlyArray<{ manifest: Manifest; on: boolean }> = [
  ...[drums, instruments, synths, bass, ensemble, arps, pads, loops].map((manifest) => ({ manifest: manifest as Manifest, on: true })),
  { manifest: animate as Manifest, on: false },
  { manifest: recorder as Manifest, on: false },
];

type Saved = { success: boolean; error?: string };
/** The domain events that make the workstation read the list again (utils/plugin-panel-refresh.ts). */
type PanelEvent = 'plugin:enabled' | 'plugin:disabled' | 'panel:order-changed';

export class BrowserPanels {
  constructor(private readonly prefix: string, private readonly changed: (type: PanelEvent, pluginId?: string) => void) {}

  list = async (): Promise<PluginInfo[]> => {
    const enabled = this.enabled();
    const order = this.order();
    const place = (id: string): number => (order.includes(id) ? order.indexOf(id) : order.length);
    return [...PANELS].sort((a, b) => place(a.manifest.id) - place(b.manifest.id)).map(({ manifest, on }, sortOrder) => {
      const active = enabled[manifest.id] ?? on;
      const meters = manifest.supportedTimeSignatures;
      return {
        id: manifest.id, displayName: manifest.displayName, version: manifest.version, description: manifest.description,
        generatorType: manifest.generatorType, status: active ? 'active' : 'disabled', enabled: active, sortOrder, builtIn: true,
        capabilities: manifest.capabilities ?? {}, rendererUrl: null, sourceUrl: null, installMethod: 'builtin',
        ...(meters === '*' || Array.isArray(meters) ? { supportedTimeSignatures: meters as string[] | '*' } : {}),
      };
    });
  };

  isEnabled = (id: string): boolean => {
    const found = PANELS.find(({ manifest }) => manifest.id === id);
    if (!found) return false;
    return this.enabled()[id] ?? found.on;
  };

  setEnabled = async (id: string, enabled: boolean): Promise<Saved> => {
    if (!PANELS.some(({ manifest }) => manifest.id === id)) return { success: false, error: `Web Studio has no panel ${String(id)}` };
    const saved = this.save('enabled', { ...this.enabled(), [id]: Boolean(enabled) });
    if (saved.success) this.changed(enabled ? 'plugin:enabled' : 'plugin:disabled', id);
    return saved;
  };

  reorder = async (ids: string[]): Promise<Saved> => {
    if (!Array.isArray(ids)) return { success: false, error: 'A list of panels is needed' };
    const saved = this.save('order', ids.filter((id) => typeof id === 'string'));
    if (saved.success) this.changed('panel:order-changed');
    return saved;
  };

  private enabled(): Record<string, boolean> {
    const held = this.read('enabled');
    return held !== null && typeof held === 'object' && !Array.isArray(held)
      ? Object.fromEntries(Object.entries(held).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) : {};
  }

  private order(): string[] {
    const held = this.read('order');
    return Array.isArray(held) ? held.filter((id): id is string => typeof id === 'string') : [];
  }

  private read(what: 'enabled' | 'order'): unknown {
    try {
      return JSON.parse(localStorage.getItem(`${this.prefix}browser-plugin-${what}`) ?? 'null');
    } catch {
      return null;
    }
  }

  private save(what: 'enabled' | 'order', value: unknown): Saved {
    try {
      localStorage.setItem(`${this.prefix}browser-plugin-${what}`, JSON.stringify(value));
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: storageErrorWords(error) };
    }
  }
}
