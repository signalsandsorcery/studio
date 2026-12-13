/**
 * Settings tools (Phase 4.1) — agent access to the electron-store user
 * settings, with a hard safety boundary:
 *
 *   - READS (`settings_get`) return any key except secret-bearing ones
 *     (provider/API-key config, analytics identity) — those are redacted.
 *   - WRITES (`settings_set`) are restricted to an explicit allowlist of
 *     user-preference namespaces. Device/input prefs are deliberately
 *     excluded — the audio_* / recording tools own those flows (they also
 *     apply the change to the engine; a bare store write would silently
 *     desync). Lifecycle flags (setupComplete, wizard, updateChecker,
 *     analytics) are not the agent's to touch.
 *
 * Covers the `settings:get` / `settings:set` / `store:get` / `store:set` /
 * `store:delete` IPC channels in the coverage ledger.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';

interface StoreLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  store: Record<string, unknown>;
}

/**
 * Lazy accessor — `src/main/index.ts` has boot side effects (single-instance
 * lock, app lifecycle) that must not run at tool-module load time (Jest
 * imports register-all-tools transitively). Same pattern as host-services'
 * dynamic tool-registry import.
 */
async function getStore(): Promise<StoreLike> {
  const mod = await import('../index');
  return mod.store as unknown as StoreLike;
}

/** Write access: exact key or `<prefix>.…` (electron-store dot paths). */
export const SETTINGS_WRITE_ALLOWLIST: readonly string[] = ['appSettings', 'settings'];

/** Keys whose VALUES may embed credentials or stable identity — never
 *  surfaced to the agent. Prefix-matched like the write allowlist. */
export const SETTINGS_READ_DENYLIST: readonly string[] = [
  'providerConfig',
  'llmProviderConfig',
  'analytics',
];

function matchesPrefix(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => key === p || key.startsWith(`${p}.`));
}

function redactDump(dump: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(dump)) {
    out[key] = matchesPrefix(key, SETTINGS_READ_DENYLIST) ? '[redacted]' : value;
  }
  return out;
}

export const settings_get: ToolDefinition = {
  name: 'settings_get',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'settings get',
    examples: ['sas settings get', 'sas run settings_get -p key=appSettings'],
  },
  description: `Read the app's user settings (electron-store).

WHEN TO USE: The user asks about an app preference, or you need to read a setting before changing it with settings_set.
INPUTS: key (optional string, supports dot paths like "appSettings.theme"). Omit for the full settings dump (secret-bearing keys redacted).
OUTPUTS: success → { changes: { key?, value } } or { changes: { settings } } for the full dump.`,
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Setting key (dot path). Omit for the full dump.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const key = typeof params.key === 'string' && params.key.length > 0 ? params.key : undefined;
    if (key && matchesPrefix(key, SETTINGS_READ_DENYLIST)) {
      return {
        success: false,
        action: 'settings_get',
        message: `Setting '${key}' is not readable by agents (may contain credentials/identity).`,
        error: 'redacted_setting',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      };
    }
    const store = await getStore();
    if (key) {
      const value = store.get(key);
      return {
        success: true,
        action: 'settings_get',
        message: `Setting '${key}' read`,
        changes: { key, value: value === undefined ? null : value },
      };
    }
    const dump = store.store;
    return {
      success: true,
      action: 'settings_get',
      message: 'Settings dump (secret-bearing keys redacted)',
      changes: { settings: redactDump(dump) },
    };
  },
};

export const settings_set: ToolDefinition = {
  name: 'settings_set',
  scope: 'project',
  deferLoading: true,
  emits: ['settings:changed'],
  cli: {
    command: 'settings set',
    examples: [
      'sas run settings_set -p key=appSettings.theme -p value=dark',
    ],
  },
  description: `Change one app setting (electron-store). Writes are restricted to user-preference namespaces (${SETTINGS_WRITE_ALLOWLIST.join(', ')}); device/input prefs go through the audio_* tools (which also apply the change to the engine), and lifecycle/analytics flags are not settable.

WHEN TO USE: The user asks to change an app preference.
INPUTS: key (string, dot path, required), value (any JSON value, required; null deletes the key).
OUTPUTS: success → { changes: { key, value, previousValue } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'Setting key (dot path) within an allowed namespace' },
      value: { description: 'New value (any JSON). null deletes the key.' },
    },
    required: ['key'],
  },
  async handler(params): Promise<OperationResult> {
    const key = typeof params.key === 'string' ? params.key : '';
    if (key.length === 0) {
      return {
        success: false,
        action: 'settings_set',
        message: "settings_set requires a non-empty 'key'",
        error: 'missing_key',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    if (!matchesPrefix(key, SETTINGS_WRITE_ALLOWLIST)) {
      return {
        success: false,
        action: 'settings_set',
        message:
          `Setting '${key}' is not agent-settable. Allowed namespaces: ` +
          `${SETTINGS_WRITE_ALLOWLIST.join(', ')}. Device/input preferences go ` +
          'through the audio_* tools instead.',
        error: 'setting_not_allowlisted',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      };
    }

    const store = await getStore();
    const previousValue = store.get(key);
    if (params.value === null || params.value === undefined) {
      store.delete(key);
    } else {
      store.set(key, params.value);
    }
    return {
      success: true,
      action: 'settings_set',
      message: `Setting '${key}' updated`,
      changes: {
        key,
        value: params.value ?? null,
        previousValue: previousValue === undefined ? null : previousValue,
      },
      events: [makeDomainEvent('settings:changed', { key })],
    };
  },
};

export const settingsTools: ToolDefinition[] = [settings_get, settings_set];
