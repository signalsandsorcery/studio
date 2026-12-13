/**
 * PluginConsentStore — the user's REMEMBERED consent answers for plugins (S-395, SDK 3.23.0 `fetchUrlText`).
 *
 * Keyed (pluginId, consent class, target); for `web` the target is a URL origin. Persisted host-only in the app's
 * settings store under `pluginConsents`, which no plugin-facing API reaches: never `plugin_data`, `plugin_secrets`
 * or a plugin's `settings` store (a plugin writes those itself and could grant itself consent). A grant is app-wide,
 * not per project.
 *
 * #589: the grants lived in the legacy music DB's `plugin_consents` table; that DB is retired (D-672), so every grant
 * silently became session-only and the user was asked again after each restart. Where the settings store cannot be
 * read or written the store still keeps a grant for this session only: "Allow always" then behaves as "allow for this
 * session", never as an error.
 *
 * Supports listing and removing from day one, for Settings → Plugins → "Sites this panel can read".
 */
import { CONSENT_CLASSES, type ConsentClass } from '../../shared/types/tool-registry.types';
import { appSettings, type SettingsHandle } from './plugin-settings-handle';

export interface PluginConsentRecord {
  pluginId: string;
  consentClass: ConsentClass;
  target: string;
  decision: 'allow';
  decidedAt: string;
  /** False when the grant lives in memory only (the settings store could not hold it). */
  persisted: boolean;
}

export const PLUGIN_CONSENTS_KEY = 'pluginConsents';

interface StoredGrant {
  pluginId: string;
  consentClass: string;
  target: string;
  decidedAt: string;
}

function asConsentClass(value: string): ConsentClass | null {
  return CONSENT_CLASSES.find((c: ConsentClass) => c === value) ?? null;
}

function keyOf(pluginId: string, consentClass: ConsentClass, target: string): string {
  return `${pluginId}\u0000${consentClass}\u0000${target}`;
}

/** The app's settings store, or null where it is not available (tests without one): grants are then session-only. */
function defaultSettings(): SettingsHandle | null {
  try {
    const s = appSettings();
    return s && typeof s.get === 'function' ? s : null;
  } catch {
    return null;
  }
}

export class PluginConsentStore {
  private static instance: PluginConsentStore | null = null;
  /** Session-only grants, used where the settings store cannot hold them. */
  private readonly memory = new Map<string, PluginConsentRecord>();

  /** `getSettings` is the seam: production uses the app's settings store; tests pass their own (or null). */
  constructor(private readonly getSettings: () => SettingsHandle | null = defaultSettings) {}

  static getInstance(): PluginConsentStore {
    if (!PluginConsentStore.instance) PluginConsentStore.instance = new PluginConsentStore();
    return PluginConsentStore.instance;
  }

  /** Test seam: a fresh singleton over the given settings getter. */
  static resetForTests(getSettings?: () => SettingsHandle | null): PluginConsentStore {
    PluginConsentStore.instance = new PluginConsentStore(getSettings);
    return PluginConsentStore.instance;
  }

  /** The persisted grants, or null when the settings store cannot be read (→ session-only grants). */
  private stored(): StoredGrant[] | null {
    try {
      const settings = this.getSettings();
      if (!settings) return null;
      const value = settings.get(PLUGIN_CONSENTS_KEY);
      return Array.isArray(value)
        ? value.filter((g: unknown): g is StoredGrant => {
            const o = g as Record<string, unknown> | null;
            return o !== null && typeof o === 'object' && typeof o.pluginId === 'string' && typeof o.consentClass === 'string' && typeof o.target === 'string' && typeof o.decidedAt === 'string';
          })
        : [];
    } catch {
      return null;
    }
  }

  /** Write the grants; false when the settings store cannot hold them. */
  private write(grants: StoredGrant[]): boolean {
    try {
      const settings = this.getSettings();
      if (!settings) return false;
      settings.set(PLUGIN_CONSENTS_KEY, grants);
      return true;
    } catch (err: unknown) {
      console.warn('[PluginConsentStore] could not persist grants; keeping them for this session:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /** Whether "allow always" survives a restart right now (the settings store is there). */
  isPersistent(): boolean {
    return this.stored() !== null;
  }

  isAllowed(pluginId: string, consentClass: ConsentClass, target: string): boolean {
    const grants = this.stored();
    if (grants?.some((g) => g.pluginId === pluginId && g.consentClass === consentClass && g.target === target)) return true;
    return this.memory.has(keyOf(pluginId, consentClass, target));
  }

  /** Remember "allow always". Returns the record (with `persisted: false` when it lives for this session only). */
  allow(pluginId: string, consentClass: ConsentClass, target: string): PluginConsentRecord {
    const decidedAt = new Date().toISOString();
    const grants = this.stored();
    if (grants) {
      const others = grants.filter((g) => !(g.pluginId === pluginId && g.consentClass === consentClass && g.target === target));
      if (this.write([...others, { pluginId, consentClass, target, decidedAt }])) {
        return { pluginId, consentClass, target, decision: 'allow', decidedAt, persisted: true };
      }
    }
    const record: PluginConsentRecord = { pluginId, consentClass, target, decision: 'allow', decidedAt, persisted: false };
    this.memory.set(keyOf(pluginId, consentClass, target), record);
    return record;
  }

  /** Every remembered grant (optionally one plugin's, one class's), persisted and session-only, ordered by target. */
  list(filter: { pluginId?: string; consentClass?: ConsentClass } = {}): PluginConsentRecord[] {
    const out = new Map<string, PluginConsentRecord>();
    for (const g of this.stored() ?? []) {
      const consentClass = asConsentClass(g.consentClass);
      if (consentClass === null) continue;
      if (filter.pluginId !== undefined && g.pluginId !== filter.pluginId) continue;
      if (filter.consentClass !== undefined && consentClass !== filter.consentClass) continue;
      out.set(keyOf(g.pluginId, consentClass, g.target), { pluginId: g.pluginId, consentClass, target: g.target, decision: 'allow', decidedAt: g.decidedAt, persisted: true });
    }
    for (const [k, rec] of this.memory) {
      if (filter.pluginId !== undefined && rec.pluginId !== filter.pluginId) continue;
      if (filter.consentClass !== undefined && rec.consentClass !== filter.consentClass) continue;
      if (!out.has(k)) out.set(k, { ...rec });
    }
    return [...out.values()].sort((a: PluginConsentRecord, b: PluginConsentRecord): number =>
      a.pluginId !== b.pluginId ? (a.pluginId < b.pluginId ? -1 : 1) : a.target < b.target ? -1 : a.target > b.target ? 1 : 0
    );
  }

  /** Forget a grant (persisted and session). Returns whether one existed. */
  remove(pluginId: string, consentClass: ConsentClass, target: string): boolean {
    let removed = this.memory.delete(keyOf(pluginId, consentClass, target));
    const grants = this.stored();
    if (grants) {
      const kept = grants.filter((g) => !(g.pluginId === pluginId && g.consentClass === consentClass && g.target === target));
      if (kept.length !== grants.length && this.write(kept)) removed = true;
    }
    return removed;
  }
}
