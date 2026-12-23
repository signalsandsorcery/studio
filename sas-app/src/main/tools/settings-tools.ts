/**
 * Settings tools (Phase 4.1) — agent access to the electron-store user
 * settings, with a hard safety boundary:
 *
 *   - READS (`settings_get`) return any key except secret-bearing ones
 *     (provider/API-key config, analytics identity) — those are redacted.
 *   - WRITES (`settings_set`) are the settings in `SETTABLE`, each applied the
 *     way the Settings window applies it. A key that nothing reads is refused:
 *     stored, it would be answered as done and change nothing. Device and
 *     input settings belong to the audio_* / recording tools, which also apply
 *     them to the engine.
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

/** The settings an agent may change, each with how the app reads and applies it. */
const SETTABLE: Readonly<Record<string, { what: string; read(): Promise<boolean>; apply(on: boolean): Promise<void> }>> = {
  loggingEnabled: {
    what: 'the log file of the app',
    read: async () => (await import('../logger')).isLoggingEnabled(),
    apply: async (on) => {
      const { enableLogging, disableLogging } = await import('../logger');
      if (on) enableLogging();
      else disableLogging();
    },
  },
};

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
      'sas run settings_set -p key=loggingEnabled -p value=false',
    ],
  },
  description: `Change one app setting, at once and for the next launch. The settings are: loggingEnabled (true or false: whether the app writes its log file; Settings → Enable Application Logs). Device and input settings go through the audio_* tools; any other key is refused.

WHEN TO USE: The user asks to turn the app's log file on or off.
INPUTS: key ("loggingEnabled", required), value (true | false, required).
OUTPUTS: success → { changes: { key, value, previousValue } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      key: { type: 'string', description: 'The setting: loggingEnabled' },
      value: { type: 'boolean', description: 'true or false' },
    },
    required: ['key', 'value'],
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
    const setting = Object.hasOwn(SETTABLE, key) ? SETTABLE[key] : undefined;
    if (!setting) {
      return {
        success: false,
        action: 'settings_set',
        message: `There is no setting '${key}' to change here. There is: ${Object.entries(SETTABLE).map(([name, { what }]) => `${name} (${what})`).join(', ')}. Audio devices and inputs have the audio_* tools.`,
        error: 'setting_not_allowlisted',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      };
    }
    if (typeof params.value !== 'boolean') {
      return {
        success: false,
        action: 'settings_set',
        message: `${key} is true or false.`,
        error: 'invalid_value',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    const previousValue = await setting.read();
    await setting.apply(params.value);
    return {
      success: true,
      action: 'settings_set',
      message: `Setting '${key}' is now ${params.value}`,
      changes: { key, value: params.value, previousValue },
      events: [makeDomainEvent('settings:changed', { key })],
    };
  },
};

export const settingsTools: ToolDefinition[] = [settings_get, settings_set];
