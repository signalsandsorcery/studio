/**
 * Plugin management tools — agent-facing CRUD on the GeneratorPlugin
 * registry. The plugins themselves are the four built-ins
 * (stems, loops, synth-generator, recorder) plus any
 * user-installed external plugins.
 *
 * Per-plugin panel mutations (stems generate, loops load) are exposed
 * via each plugin's *skill* declaration and surface
 * automatically through `pluginRegistry.getSkillsAsToolDefinitions()` —
 * we don't wrap them again here. This module ships only the *meta*
 * controls a user/agent needs to drive the Plugin Manager panel:
 *
 *   plugin_list           — enumerate plugins + status + enabled flag
 *   plugin_enable         — enable by id
 *   plugin_disable        — disable by id
 *   plugin_get_skills     — list one plugin's exposed skills
 *   plugin_remove         — uninstall an EXTERNAL plugin (Phase 5)
 *   plugin_install        — install external plugin(s) from GitHub (Phase 5)
 */

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { PluginRegistry } from '../services/plugin-registry';
import {
  requireProjectAsync,
  requirePluginEnabled,
} from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { applyPluginEnabled } from '../services/plugin-enable-service';

// ---------------------------------------------------------------------------
// plugin_list
// ---------------------------------------------------------------------------

export const plugin_list: ToolDefinition = {
  name: 'plugin_list',
  deferLoading: false, // Always discoverable — agents call this before any plugin op.
  cli: {
    command: 'plugin list',
    examples: ['sas plugin_list', 'sas plugin list --pretty'],
  },
  description: `List every plugin registered with the app, including its enabled state, current lifecycle status, and a short description.

WHEN TO USE: Before enabling/disabling a plugin, before referring to "the stems plugin", or whenever the agent needs to know what's installed.
WHEN NOT TO USE: To list per-plugin SKILLS (the agent-facing surface they expose), use plugin_get_skills.
INPUTS: none.
OUTPUTS: success → { changes: { plugins: [{id, displayName, version, enabled, status}] } }.
PREREQUISITES: none (works before any project is open, on either engine).`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: {
    type: 'object',
    properties: {
      plugins: {
        type: 'array',
        description: 'Registered plugin descriptors.',
      },
    },
    required: ['plugins'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'plugin_list';
    // The registered panel plugins are machine state, never project truth (as plugin_enable, S-600): no project gate,
    // so the list answers with no project open and on projects made with the new engine (D-499).

    try {
      const registry = PluginRegistry.getInstance();
      const all = registry.getAllPlugins();
      const summary = all.map((reg) => ({
        id: reg.plugin.id,
        displayName: reg.manifest.displayName,
        version: reg.plugin.version,
        description: reg.plugin.description,
        enabled: reg.enabled,
        status: reg.status,
        sortOrder: reg.sortOrder,
      }));
      return {
        success: true,
        action,
        message: `Found ${summary.length} plugin(s)`,
        changes: { plugins: summary },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list plugins',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// plugin_enable
// ---------------------------------------------------------------------------

export const plugin_enable: ToolDefinition = {
  name: 'plugin_enable',
  deferLoading: true,
  cli: {
    command: 'plugin enable',
    examples: ['sas plugin_enable --plugin-id @signalsandsorcery/stems'],
  },
  description: `Enable a plugin by id. Triggers activation if not already active. Idempotent — enabling an already-enabled plugin is a no-op.

WHEN TO USE: User asks to turn on a specific plugin ("enable stems", "activate the loops plugin").
WHEN NOT TO USE: To trigger a single skill from an enabled plugin, call the skill directly via tool_search.
INPUTS: pluginId="<plugin-id>" (required, e.g. "@signalsandsorcery/stems").
OUTPUTS: success → { changes: { pluginId, enabled: true, status }, events: [plugin:enabled] }.
PREREQUISITES: none (works before any project is open, on either engine).`,
  scope: 'project',
  emits: ['plugin:enabled'],
  inputSchema: {
    type: 'object',
    properties: {
      pluginId: { type: 'string', description: 'Plugin id (e.g. @ns/name)' },
    },
    required: ['pluginId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'plugin_enable';
    // S-600 (D-475): no project gate. Settings → Plugins (plugin:setEnabled) works before any project is open and on
    // projects made with the new engine: the choice is machine state, never project truth.

    const pluginId = String(params.pluginId ?? '');
    if (!pluginId) {
      return {
        success: false,
        action,
        message: 'pluginId required',
        error: 'Missing pluginId',
        remediation: mkRemediation('validation_failed', {
          reason: 'This action needs a pluginId; the agent likely skipped plugin discovery.',
          fix: 'List the registered plugins and pass one of their ids via --plugin-id.',
          cli: 'sas plugin list',
          mcp: { tool: 'plugin_list', args: {} },
        }),
      };
    }

    try {
      const registry = PluginRegistry.getInstance();
      const reg = registry.get(pluginId);
      if (!reg) {
        const available = registry.getAllPlugins().map((r) => r.plugin.id);
        const remediation = mkRemediation('plugin_not_enabled', {
          reason: `Plugin '${pluginId}' is not registered.`,
          fix:
            available.length > 0
              ? `Available: ${available.join(', ')}.`
              : 'No plugins are registered.',
        });
        return {
          success: false,
          action,
          message: 'Plugin not registered',
          error: 'Plugin not registered',
          remediation,
          suggestion: remediationToSuggestion(remediation),
          changes: { availablePlugins: available },
        };
      }
      // S-600 (D-475): the Settings toggle's body (persisted, activated with its host), not the registry flag alone
      await applyPluginEnabled(pluginId, true);
      return {
        success: true,
        action,
        message: `Enabled '${pluginId}'`,
        changes: {
          pluginId,
          enabled: true,
          status: registry.getStatus(pluginId),
        },
        events: [makeDomainEvent('plugin:enabled', { pluginId, name: reg.manifest.displayName })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to enable plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// plugin_disable
// ---------------------------------------------------------------------------

export const plugin_disable: ToolDefinition = {
  name: 'plugin_disable',
  deferLoading: true,
  cli: {
    command: 'plugin disable',
    examples: ['sas plugin_disable --plugin-id @signalsandsorcery/recorder'],
  },
  description: `Disable a plugin by id. Triggers deactivation if currently active. Idempotent.

WHEN TO USE: User asks to turn off a plugin ("disable recorder", "stop the stems generator"). Useful when a plugin is misbehaving or to free resources.
WHEN NOT TO USE: To uninstall a plugin entirely, use plugin_remove.
INPUTS: pluginId="<plugin-id>" (required).
OUTPUTS: success → { changes: { pluginId, enabled: false, status }, events: [plugin:disabled] }.
PREREQUISITES: plugin_enabled (no project needed).`,
  scope: 'project',
  emits: ['plugin:disabled'],
  inputSchema: {
    type: 'object',
    properties: {
      pluginId: { type: 'string', description: 'Plugin id (e.g. @ns/name)' },
    },
    required: ['pluginId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'plugin_disable';
    // S-600 (D-475): no project gate, as plugin_enable (Settings → Plugins needs none).

    const pluginId = String(params.pluginId ?? '');
    if (!pluginId) {
      return {
        success: false,
        action,
        message: 'pluginId required',
        error: 'Missing pluginId',
        remediation: mkRemediation('validation_failed', {
          reason: 'This action needs a pluginId; the agent likely skipped plugin discovery.',
          fix: 'List the registered plugins and pass one of their ids via --plugin-id.',
          cli: 'sas plugin list',
          mcp: { tool: 'plugin_list', args: {} },
        }),
      };
    }

    const enabledGate = await requirePluginEnabled(pluginId, action);
    if (!enabledGate.ok) return enabledGate.errorResult;

    try {
      const registry = PluginRegistry.getInstance();
      await applyPluginEnabled(pluginId, false);
      return {
        success: true,
        action,
        message: `Disabled '${pluginId}'`,
        changes: {
          pluginId,
          enabled: false,
          status: registry.getStatus(pluginId),
        },
        events: [makeDomainEvent('plugin:disabled', { pluginId, name: registry.get(pluginId)?.manifest.displayName })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to disable plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// plugin_get_skills
// ---------------------------------------------------------------------------

export const plugin_get_skills: ToolDefinition = {
  name: 'plugin_get_skills',
  deferLoading: true,
  cli: {
    command: 'plugin skills',
    examples: ['sas plugin_get_skills --plugin-id @signalsandsorcery/stems'],
  },
  description: `List the skills (agent-callable surfaces) declared by a single plugin.

WHEN TO USE: After plugin_list, to see what each plugin can do at the agent layer. Skills surface as discoverable tools via tool_search once the plugin is active.
WHEN NOT TO USE: For low-level plugin parameters (a synth's filter cutoff, a reverb's wet), use the FX rack tools instead — those operate on engine plugins, not SDK generator plugins.
INPUTS: pluginId="<plugin-id>" (required).
OUTPUTS: success → { changes: { pluginId, skills: [{name, description, inputSchema}] } }.
PREREQUISITES: none (works before any project is open, on either engine).`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      pluginId: { type: 'string', description: 'Plugin id (e.g. @ns/name)' },
    },
    required: ['pluginId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'plugin_get_skills';
    // A registered plugin's declared skills are machine state (its manifest), never project truth: no project gate,
    // like plugin_list (D-499).

    const pluginId = String(params.pluginId ?? '');
    if (!pluginId) {
      return {
        success: false,
        action,
        message: 'pluginId required',
        error: 'Missing pluginId',
        remediation: mkRemediation('validation_failed', {
          reason: 'This action needs a pluginId; the agent likely skipped plugin discovery.',
          fix: 'List the registered plugins and pass one of their ids via --plugin-id.',
          cli: 'sas plugin list',
          mcp: { tool: 'plugin_list', args: {} },
        }),
      };
    }

    try {
      const registry = PluginRegistry.getInstance();
      if (!registry.get(pluginId)) {
        const available = registry.getAllPlugins().map((r) => r.plugin.id);
        const remediation = mkRemediation('plugin_not_enabled', {
          reason: `Plugin '${pluginId}' is not registered.`,
          fix:
            available.length > 0
              ? `Available: ${available.join(', ')}.`
              : 'No plugins are registered.',
        });
        return {
          success: false,
          action,
          message: 'Plugin not registered',
          error: 'Plugin not registered',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      const skills = registry.getPluginSkills(pluginId);
      return {
        success: true,
        action,
        message: `Plugin '${pluginId}' declares ${skills.length} skill(s)`,
        changes: {
          pluginId,
          skills: skills.map((s) => ({
            id: s.id,
            description: s.description,
            inputSchema: s.inputSchema,
            isReadOnly: s.isReadOnly === true,
          })),
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list plugin skills',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// plugin_remove
// ---------------------------------------------------------------------------

export const plugin_remove: ToolDefinition = {
  name: 'plugin_remove',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['plugin:removed'],
  cli: {
    command: 'plugin remove',
    examples: ['sas run plugin_remove -p pluginId=@user/my-plugin'],
  },
  description: `Uninstall an EXTERNAL plugin: deactivates it and deletes its files from the plugins directory. IRREVERSIBLE — reinstalling requires the original source (plugin_install with its repo URL). Built-in plugins cannot be removed (disable them with plugin_disable instead).

WHEN TO USE: User asks to uninstall/delete a plugin they previously installed.
WHEN NOT TO USE: To just turn a plugin off, use plugin_disable (reversible). For built-ins, removal is refused by design.
INPUTS: pluginId="<plugin-id>" (required — from plugin_list).
OUTPUTS: success → { changes: { pluginId, removed: true } } and a plugin:removed event. Built-in → failure with error 'unsupported_value'.
PREREQUISITES: project_bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      pluginId: { type: 'string', description: 'Plugin id (e.g. @ns/name)' },
    },
    required: ['pluginId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'plugin_remove';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const pluginId = String(params.pluginId ?? '');
    if (!pluginId) {
      return {
        success: false,
        action,
        message: 'pluginId required',
        error: 'Missing pluginId',
        remediation: mkRemediation('validation_failed', {
          reason: 'This action needs a pluginId; the agent likely skipped plugin discovery.',
          fix: 'List the registered plugins and pass one of their ids via --plugin-id.',
          cli: 'sas list-actions | grep plugin',
          mcp: { tool: 'plugin_list', args: {} },
        }),
      };
    }

    try {
      const registry = PluginRegistry.getInstance();
      const reg = registry.get(pluginId);
      if (!reg) {
        const available = registry.getAllPlugins().map((r) => r.plugin.id);
        const remediation = mkRemediation('plugin_not_enabled', {
          reason: `Plugin '${pluginId}' is not registered.`,
          fix:
            available.length > 0
              ? `Available: ${available.join(', ')}.`
              : 'No plugins are registered.',
        });
        return {
          success: false,
          action,
          message: 'Plugin not registered',
          error: 'Plugin not registered',
          remediation,
          suggestion: remediationToSuggestion(remediation),
          changes: { availablePlugins: available },
        };
      }
      // Same guard as the 'plugin:remove' IPC handler: built-ins are part of
      // the app bundle and can only be disabled, never removed.
      if (reg.manifest.builtIn) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `'${pluginId}' is a built-in plugin — it ships with the app and cannot be removed.`,
          fix: 'Disable it instead with plugin_disable.',
          cli: `sas plugin_disable --plugin-id ${pluginId}`,
          mcp: { tool: 'plugin_disable', args: { pluginId } },
        });
        return {
          success: false,
          action,
          message: 'Cannot remove built-in plugins',
          error: 'unsupported_value',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }

      const { removePlugin } = await import('../services/plugin-loader');
      await removePlugin(pluginId);
      return {
        success: true,
        action,
        message: `Removed plugin '${pluginId}'`,
        changes: { pluginId, removed: true },
        events: [makeDomainEvent('plugin:removed', { pluginId })],
        nextSteps: [
          {
            description: 'Confirm the remaining plugins',
            cli: 'sas plugin_list',
            mcp: { tool: 'plugin_list', args: {} },
            priority: 'secondary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to remove plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// plugin_install
// ---------------------------------------------------------------------------

export const plugin_install: ToolDefinition = {
  name: 'plugin_install',
  scope: 'project',
  deferLoading: true,
  // Downloads AND executes third-party code — the approval card shows the
  // params so the user sees the exact repo URL(s) before allowing.
  irreversible: true,
  emits: ['plugin:installed'],
  cli: {
    command: 'plugin install',
    examples: [
      'sas run plugin_install -p repoUrl=https://github.com/user/sas-plugin-foo',
      'sas run plugin_install -p repoUrls=\'["https://github.com/a/x","https://github.com/b/y"]\'',
    ],
  },
  description: `Install external plugin(s) from GitHub repository URL(s). Downloads and runs THIRD-PARTY code — the approval gate shows the URL(s) to the user before anything happens. Accepts a single repoUrl or a repoUrls batch (the batch mirrors the UI's "install missing plugins" flow when a .sasproj lists dependencies). A relaunch is required before an installed plugin's panel appears — tell the user to restart the app (packaged builds offer an in-app relaunch prompt); do NOT attempt to relaunch yourself.

WHEN TO USE: User asks to install a plugin from a repo URL, or a project that was opened lacks plugins whose source URLs are known.
WHEN NOT TO USE: For engine FX/instrument plugins (VST3/AU), use the rack tools — this installs SDK GeneratorPlugins only.
INPUTS: repoUrl="https://github.com/user/repo" (single) OR repoUrls=[...] (batch). Exactly one of the two is required.
OUTPUTS: success → { changes: { installed: [{pluginId, displayName}], failed: [{repoUrl, error}], requiresRestart: true } } with one plugin:installed event per installed plugin. Partial batch failures keep success=true with the failures listed; success=false only when EVERY install failed.
PREREQUISITES: project_bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      repoUrl: { type: 'string', description: 'GitHub repository URL of the plugin.' },
      repoUrls: {
        type: 'array',
        items: { type: 'string' },
        description: 'Batch of GitHub repository URLs (covers "install missing plugins").',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'plugin_install';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const urls: string[] = [];
    if (typeof params.repoUrl === 'string' && params.repoUrl.trim()) {
      urls.push(params.repoUrl.trim());
    }
    if (Array.isArray(params.repoUrls)) {
      for (const u of params.repoUrls as unknown[]) {
        if (typeof u === 'string' && u.trim()) urls.push(u.trim());
      }
    }
    if (urls.length === 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'plugin_install needs a repoUrl (single) or repoUrls (batch) — none was provided.',
        fix: 'Pass the GitHub repository URL of the plugin to install.',
        cli: 'sas run plugin_install -p repoUrl=https://github.com/user/repo',
        mcp: { tool: 'plugin_install', args: { repoUrl: 'https://github.com/user/repo' } },
      });
      return {
        success: false,
        action,
        message: 'No repository URL provided',
        error: 'validation_failed',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const { installFromGitHub } = await import('../services/plugin-installer');
      // Sequential per-URL aggregation — same semantics as the
      // 'plugin:installMissing' IPC handler's loop.
      const installed: Array<{ pluginId: string; displayName: string }> = [];
      const failed: Array<{ repoUrl: string; error: string }> = [];
      for (const repoUrl of urls) {
        const result = await installFromGitHub(repoUrl);
        if (result.success && result.pluginId) {
          installed.push({
            pluginId: result.pluginId,
            displayName: result.displayName || result.pluginId,
          });
        } else {
          failed.push({ repoUrl, error: result.error || 'Unknown error' });
        }
      }

      if (installed.length === 0) {
        return {
          success: false,
          action,
          message: `All ${urls.length} install(s) failed`,
          error: failed.map((f) => `${f.repoUrl}: ${f.error}`).join('; '),
          changes: { installed, failed },
          suggestion:
            'Check each URL points at a public GitHub repo with a valid S&S plugin manifest and a built release bundle.',
        };
      }

      return {
        success: true,
        action,
        message:
          failed.length > 0
            ? `Installed ${installed.length} of ${urls.length} plugin(s); ${failed.length} failed`
            : `Installed ${installed.length} plugin(s) — restart the app to load ${installed.length === 1 ? 'it' : 'them'}`,
        changes: { installed, failed, requiresRestart: true },
        events: installed.map((p) => makeDomainEvent('plugin:installed', { pluginId: p.pluginId })),
        nextSteps: [
          {
            description: 'Confirm registration state (newly installed plugins show after a relaunch)',
            cli: 'sas plugin_list',
            mcp: { tool: 'plugin_list', args: {} },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Plugin install failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const panel_reorder: ToolDefinition = {
  name: 'panel_reorder',
  deferLoading: true,
  emits: ['panel:order-changed'],
  cli: {
    command: 'plugins reorder',
    examples: [
      'sas run panel_reorder --json-body \'{"panels":["Drums","Synth","Loops"]}\'',
    ],
  },
  description: `Reorder the workstation's plugin panels (accordion sections) — "put the drums panel on top". Cosmetic UI order, persisted across restarts (same store as Settings ▲/▼).

WHEN TO USE: The user wants panels arranged differently.
WHEN NOT TO USE: To enable/disable a panel use plugin_enable / plugin_disable. For track rows INSIDE a panel use track_reorder.
INPUTS: panels=["Drums","Synth"] (2+ plugin ids or display names in desired top-to-bottom order; a PARTIAL list is fine — mentioned panels go first, the rest keep their current relative order).
OUTPUTS: success → { changes: { order } } (full resulting order, top to bottom). Failure → { suggestion } naming the known panels when a name doesn't match.`,
  inputSchema: {
    type: 'object',
    properties: {
      panels: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Plugin ids or display names in desired top-to-bottom order. Partial lists allowed.',
      },
    },
    required: ['panels'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'panel_reorder';
    const wanted = Array.isArray(params.panels)
      ? (params.panels as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      : [];
    if (wanted.length < 2) {
      return {
        success: false,
        action,
        message: 'panel_reorder needs at least two panel names',
        error: 'too few panels',
        suggestion: 'Pass panels=["Drums","Synth",…] — the desired top-to-bottom order.',
      };
    }

    const registry = PluginRegistry.getInstance();
    const all = registry.getAllPlugins();
    const known = all.map((r) => ({ id: r.plugin.id, name: r.plugin.displayName }));

    const resolvedIds: string[] = [];
    for (const sel of wanted) {
      const lower = sel.trim().toLowerCase();
      const matches = known.filter(
        (k) => k.id.toLowerCase() === lower || k.name.toLowerCase() === lower
      );
      if (matches.length === 0) {
        return {
          success: false,
          action,
          message: `No panel matches "${sel}"`,
          error: 'unknown panel',
          suggestion: `Known panels: ${known.map((k) => k.name).join(', ')}. Use the display name or plugin id.`,
        };
      }
      const id = matches[0].id;
      if (!resolvedIds.includes(id)) resolvedIds.push(id);
    }

    // Mentioned panels first (given order), then the rest in their current
    // relative order — a partial list never scrambles unmentioned panels.
    const fullOrder = [
      ...resolvedIds,
      ...known.map((k) => k.id).filter((id) => !resolvedIds.includes(id)),
    ];
    // Validate-then-persist, same two-phase discipline as the plugin:reorder
    // IPC handler (an unknown id throws before any row is written).
    const { setPersistedSortOrder } = await import('../services/plugin-sort-order-store');
    for (let i = 0; i < fullOrder.length; i++) {
      registry.setSortOrder(fullOrder[i], i);
    }
    for (let i = 0; i < fullOrder.length; i++) {
      setPersistedSortOrder(fullOrder[i], i);
    }

    const nameOf = (id: string): string => known.find((k) => k.id === id)?.name ?? id;
    return {
      success: true,
      action,
      message: `Panel order: ${fullOrder.map(nameOf).join(' → ')}`,
      changes: { order: fullOrder.map(nameOf) },
      events: [makeDomainEvent('panel:order-changed', { order: fullOrder })],
    };
  },
};

export const pluginManagementTools: ToolDefinition[] = [
  plugin_list,
  plugin_enable,
  plugin_disable,
  plugin_get_skills,
  plugin_remove,
  plugin_install,
  panel_reorder,
];
