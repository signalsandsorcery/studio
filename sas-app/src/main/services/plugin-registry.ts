/**
 * Plugin Registry
 *
 * Singleton that manages the lifecycle of generator plugins:
 * - Discovery & loading
 * - Enable/disable
 * - Ordering
 * - Activation/deactivation
 *
 * Mirrors the ToolRegistry pattern but for UI generator plugins.
 */

import { contributeAgentSkills, withdrawAgentSkills } from './skill-loader';
import type Database from 'better-sqlite3';
import type {
  GeneratorPlugin,
  PluginRegistration,
  PluginStatus,
  PluginManifest,
  PluginHost,
  PluginSkill,
} from '../../shared/types/plugin-sdk.types';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { PLUGIN_SDK_VERSION } from '../../shared/constants/sdk-version';
import type { ToolDefinition } from '../../shared/types/tool-registry.types';

/**
 * Report of a plugin referenced by tracks in a project but not currently
 * registered on this machine. Used by the project-load path to render the
 * missing-plugins banner and to decide which tracks to auto-mute.
 */
export interface MissingPluginReport {
  /** Plugin id as recorded on tracks (e.g. '@user/my-chord-gen') */
  pluginId: string;
  /** True if any affected track is flagged plugin_requires_runtime=1 */
  requiresRuntime: boolean;
  /** Track DB UUIDs from the `tracks` table referencing this plugin */
  trackIds: string[];
  /** Track DB UUIDs from the `audio_tracks` table referencing this plugin */
  audioTrackIds: string[];
}

/**
 * Instrument ids that ship with the app (always available) or are DB markers
 * for the built-in sampler (not real loadable plugin ids). These must never
 * be reported as "missing".
 */
export const BUILTIN_INSTRUMENT_IDS = new Set<string>([
  'VST3-Surge XT-4e479fad-190e4fbd', // bundled Surge XT
  'sas.drum-sampler', // built-in sampler marker
  'sas.instrument-sampler', // built-in sampler marker
]);

/** Timeout for plugin deactivation (ms) */
const DEACTIVATE_TIMEOUT_MS = 5000;

/** Default max tracks a plugin can create per scene */
export const DEFAULT_MAX_TRACKS_PER_PLUGIN = 16;

export class PluginRegistry {
  private static instance: PluginRegistry | null = null;
  private plugins: Map<string, PluginRegistration> = new Map();
  /** Skills declared by active plugins, keyed by pluginId */
  private pluginSkills: Map<string, PluginSkill[]> = new Map();

  private constructor() {
    // singleton
  }

  static getInstance(): PluginRegistry {
    if (!PluginRegistry.instance) {
      PluginRegistry.instance = new PluginRegistry();
    }
    return PluginRegistry.instance;
  }

  /**
   * Register a plugin with its manifest and optional host.
   * Plugin starts in 'pending' status until activated.
   */
  register(
    plugin: GeneratorPlugin,
    manifest: PluginManifest,
    options?: { sortOrder?: number; enabled?: boolean }
  ): void {
    if (this.plugins.has(plugin.id)) {
      console.warn(`[PluginRegistry] Overwriting existing plugin: ${plugin.id}`);
    }

    const registration: PluginRegistration = {
      plugin,
      status: 'pending',
      manifest,
      host: null,
      sortOrder: options?.sortOrder ?? this.plugins.size,
      enabled: options?.enabled ?? true,
    };

    this.plugins.set(plugin.id, registration);
    this.notLoaded.delete(plugin.id);
    console.log(`[PluginRegistry] Registered plugin: ${plugin.id} (${manifest.displayName})`);
  }

  /** Registered by registerFailed: there is no code behind them to turn on. */
  private readonly notLoaded = new Set<string>();

  /** Whether this one is only in the list because it could not be loaded. */
  isNotLoaded(pluginId: string): boolean {
    return this.notLoaded.has(pluginId);
  }

  /** A plugin that is there and can't run: it stays in the list with its reason, and is never activated or shown. */
  registerFailed(manifest: PluginManifest, error: string, options?: { sortOrder?: number }): void {
    const none = async (): Promise<void> => undefined;
    this.register({ ...manifest, activate: none, deactivate: none, getUIComponent: () => () => null, getSettingsSchema: () => null }, manifest, { ...options, enabled: false });
    Object.assign(this.plugins.get(manifest.id)!, { status: 'failed', error });
    this.notLoaded.add(manifest.id);
  }

  /**
   * Activate a registered plugin by calling plugin.activate(host).
   * On success, status moves to 'active'. On failure, 'failed'.
   * Checks SDK version compatibility before activation.
   */
  async activate(pluginId: string, host: PluginHost): Promise<void> {
    const reg = this.plugins.get(pluginId);
    if (!reg) {
      throw new Error(`[PluginRegistry] Plugin not registered: ${pluginId}`);
    }

    if (!reg.enabled) {
      console.log(`[PluginRegistry] Skipping activation of disabled plugin: ${pluginId}`);
      reg.status = 'disabled';
      return;
    }

    // Check SDK version compatibility
    const requiredVersion = reg.manifest.minHostVersion ?? reg.plugin.minHostVersion;
    if (requiredVersion && !this.isVersionCompatible(requiredVersion, PLUGIN_SDK_VERSION)) {
      reg.status = 'incompatible';
      reg.error = `Plugin requires SDK ${requiredVersion}, host provides ${PLUGIN_SDK_VERSION}`;
      console.warn(`[PluginRegistry] Incompatible plugin ${pluginId}: ${reg.error}`);
      return;
    }

    try {
      reg.host = host;
      await reg.plugin.activate(host);
      reg.status = 'active';

      // Collect LLM-callable skills from the plugin AND materialize them as
      // deferred tools in the ToolRegistry so PI / CLI agents can reach
      // them via `tool_search`. Without this step `getSkills()` declares
      // a surface that nobody can invoke.
      if (reg.plugin.getSkills) {
        try {
          const skills = reg.plugin.getSkills();
          if (skills.length > 0) {
            this.pluginSkills.set(pluginId, skills);
            this.registerSkillsAsTools(pluginId, skills, host);
            console.log(
              `[PluginRegistry] Collected ${skills.length} skill(s) from ${pluginId}: ${skills.map((s) => s.id).join(', ')}`
            );
          }
        } catch (skillError: unknown) {
          const msg = skillError instanceof Error ? skillError.message : String(skillError);
          console.warn(`[PluginRegistry] Failed to collect skills from ${pluginId}: ${msg}`);
        }
      }

      await contributeAgentSkills(pluginId, reg.plugin, this.registeredSkillToolsByPlugin.get(pluginId) ?? []);

      console.log(`[PluginRegistry] Activated plugin: ${pluginId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      reg.status = 'failed';
      reg.error = message;
      console.error(`[PluginRegistry] Failed to activate plugin ${pluginId}:`, message);
    }
  }

  /**
   * Tool names registered with the global ToolRegistry on behalf of plugins.
   * Keyed by pluginId so deactivation can clean up its own entries without
   * racing against other plugins.
   */
  private registeredSkillToolsByPlugin: Map<string, string[]> = new Map();

  /**
   * Register a plugin's declared skills as deferred tools in the
   * ToolRegistry. Deferred (deferLoading:true) so they don't bloat the
   * default chat-plugin surface — agents reach them via tool_search.
   */
  private registerSkillsAsTools(
    pluginId: string,
    skills: PluginSkill[],
    host: PluginHost,
  ): void {
    // Lazy import to break the import cycle: tool-registry → ... → plugin-registry.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { ToolRegistry } = require('./tool-registry') as typeof import('./tool-registry');
    const { getSkillRegistration } = require('./plugin-skill-handlers') as typeof import('./plugin-skill-handlers');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const toolRegistry = ToolRegistry.getInstance();

    const registered: string[] = [];
    for (const skill of skills) {
      const registration = getSkillRegistration(pluginId, skill.id);
      if (!registration) {
        // A skill schema with no handler is observable but inert — log so
        // we notice during development, but don't fail activation.
        console.warn(
          `[PluginRegistry] Skill '${pluginId}:${skill.id}' declared but no handler registered in plugin-skill-handlers.ts`
        );
        continue;
      }
      // Visibility is per-skill: most skills defer (progressive disclosure via
      // tool_search), generation skills surface on the default list.
      const { handler, deferLoading = true } = registration;
      const toolName = `plugin:${pluginId}:${skill.id}`;
      // Meter gate (SDK 2.50.0): the tool-layer twin of the host's
      // assertSceneMeterSupported(). Refuses with the standard remediation
      // envelope BEFORE the handler runs when the ACTIVE scene's time
      // signature falls outside the owning plugin's manifest declaration
      // (undeclared ⇒ 4/4-only). Declaration read lazily at execution time
      // so it tracks the registered manifest, not activation-time state.
      toolRegistry.register({
        name: toolName,
        description: skill.description,
        inputSchema: skill.inputSchema,
        deferLoading,
        scope: 'scene',
        handler: async (params: Record<string, unknown>) => {
          /* eslint-disable-next-line @typescript-eslint/no-require-imports */
          const { checkPluginSceneMeter } = require('../tools/lib/meter-guard') as typeof import('../tools/lib/meter-guard');
          const declared = this.get(pluginId)?.manifest.supportedTimeSignatures;
          // S-639 B6 (D-499): on a core project a served skill runs with the core skill host (every host call through
          // the panel door: core host handlers, never the music DB), and the meter gate judges the scene that host
          // captured; the legacy path is unchanged.
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { isCoreProjectOpen } = require('./core-project-state') as typeof import('./core-project-state');
          /* eslint-enable @typescript-eslint/no-require-imports */
          if (isCoreProjectOpen()) {
            const { runCoreSkill } = await import('./core-skill-host');
            return runCoreSkill(toolName, pluginId, host, (coreHost) => handler(params, coreHost), (sceneId) =>
              checkPluginSceneMeter(pluginId, declared, toolName, sceneId)
            );
          }
          const refusal = checkPluginSceneMeter(
            pluginId,
            declared,
            toolName,
          );
          if (refusal) return refusal;
          return handler(params, host);
        },
      });
      registered.push(toolName);
    }
    if (registered.length > 0) {
      this.registeredSkillToolsByPlugin.set(pluginId, registered);
    }
  }

  /**
   * Drop the tools registered on behalf of this plugin from the
   * ToolRegistry. Called from deactivate(). Idempotent — safe to call
   * multiple times.
   */
  private unregisterSkillTools(pluginId: string): void {
    const names = this.registeredSkillToolsByPlugin.get(pluginId);
    if (!names || names.length === 0) return;
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { ToolRegistry } = require('./tool-registry') as typeof import('./tool-registry');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const toolRegistry = ToolRegistry.getInstance();
    for (const name of names) {
      toolRegistry.unregister(name);
    }
    this.registeredSkillToolsByPlugin.delete(pluginId);
  }

  /**
   * Simple semver gte check: hostVersion >= requiredVersion.
   * Only handles major.minor.patch (no pre-release tags).
   */
  private isVersionCompatible(requiredVersion: string, hostVersion: string): boolean {
    const parse = (v: string): number[] =>
      v.split('.').map((n: string) => parseInt(n, 10) || 0);

    const req = parse(requiredVersion);
    const host = parse(hostVersion);

    for (let i = 0; i < 3; i++) {
      const r = req[i] ?? 0;
      const h = host[i] ?? 0;
      if (h > r) return true;
      if (h < r) return false;
    }
    return true; // Equal
  }

  /**
   * Deactivate a plugin. Enforces a timeout — if plugin.deactivate()
   * doesn't complete within DEACTIVATE_TIMEOUT_MS, it's force-killed.
   */
  async deactivate(pluginId: string): Promise<void> {
    const reg = this.plugins.get(pluginId);
    if (!reg) {
      return;
    }

    if (reg.status !== 'active') {
      return;
    }

    try {
      await Promise.race([
        (async (): Promise<void> => {
          // Without its panel a recording could not be stopped any more, and would keep the app from quitting.
          const { stopTakeOfPanel } = await import('./core-recording-store');
          await stopTakeOfPanel(pluginId);
          await reg.plugin.deactivate();
        })(),
        new Promise<void>((_, reject) =>
          setTimeout(
            () => reject(new Error('Plugin deactivation timed out')),
            DEACTIVATE_TIMEOUT_MS
          )
        ),
      ]);
      console.log(`[PluginRegistry] Deactivated plugin: ${pluginId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[PluginRegistry] Error deactivating plugin ${pluginId}: ${message}`);
    } finally {
      reg.status = 'disabled';
      reg.host = null;
      this.pluginSkills.delete(pluginId);
      this.unregisterSkillTools(pluginId);
      withdrawAgentSkills(pluginId);
    }
  }

  /** Forget a plugin whose folder is gone: it is not listed any more. */
  async remove(pluginId: string): Promise<void> {
    await this.deactivate(pluginId);
    this.plugins.delete(pluginId);
    this.pluginSkills.delete(pluginId);
  }

  /**
   * Deactivate all active plugins (for app shutdown).
   */
  async deactivateAll(): Promise<void> {
    const activePlugins = this.getActivePlugins();
    const deactivations = activePlugins.map((reg) =>
      this.deactivate(reg.plugin.id)
    );
    await Promise.allSettled(deactivations);
    console.log(`[PluginRegistry] All plugins deactivated`);
  }

  /**
   * Enable or disable a plugin. If disabling an active plugin,
   * deactivates it first.
   */
  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    const reg = this.plugins.get(pluginId);
    if (!reg) {
      throw new Error(`[PluginRegistry] Plugin not registered: ${pluginId}`);
    }

    if (enabled && this.notLoaded.has(pluginId)) throw new Error(`${reg.manifest.displayName} can't be turned on: ${reg.error}`);

    if (!enabled && reg.status === 'active') {
      await this.deactivate(pluginId);
    }

    reg.enabled = enabled;
    reg.status = enabled ? 'pending' : 'disabled';
    console.log(`[PluginRegistry] Plugin ${pluginId} ${enabled ? 'enabled' : 'disabled'}`);
  }

  /**
   * Update sort order for a plugin.
   */
  setSortOrder(pluginId: string, sortOrder: number): void {
    const reg = this.plugins.get(pluginId);
    if (!reg) {
      throw new Error(`[PluginRegistry] Plugin not registered: ${pluginId}`);
    }
    reg.sortOrder = sortOrder;
  }

  /**
   * Get a single plugin registration.
   */
  get(pluginId: string): PluginRegistration | undefined {
    return this.plugins.get(pluginId);
  }

  /**
   * Check if a plugin is registered.
   */
  has(pluginId: string): boolean {
    return this.plugins.has(pluginId);
  }

  /**
   * Assert the owning plugin is registered on this machine. Used by
   * regeneration/edit gates — disabled counts as installed, only a missing
   * registration throws. Throws `PLUGIN_NOT_INSTALLED` otherwise.
   */
  assertInstalled(pluginId: string): void {
    if (this.plugins.has(pluginId)) return;
    throw new PluginError(
      'PLUGIN_NOT_INSTALLED',
      `Plugin "${pluginId}" is not installed on this machine — cannot regenerate or edit tracks it owns.`,
      { pluginId }
    );
  }

  /**
   * Get all active (successfully activated and enabled) plugin registrations,
   * sorted by sortOrder.
   */
  getActivePlugins(): PluginRegistration[] {
    return this.getSortedPlugins().filter((reg) => reg.status === 'active');
  }

  /**
   * Get all enabled plugin registrations (active or pending), sorted by sortOrder.
   */
  getEnabledPlugins(): PluginRegistration[] {
    return this.getSortedPlugins().filter((reg) => reg.enabled);
  }

  /**
   * Get all registered plugins, sorted by sortOrder.
   */
  getAllPlugins(): PluginRegistration[] {
    return this.getSortedPlugins();
  }

  /**
   * Get the status of a specific plugin.
   */
  getStatus(pluginId: string): PluginStatus | undefined {
    return this.plugins.get(pluginId)?.status;
  }

  /** Number of registered plugins */
  get size(): number {
    return this.plugins.size;
  }

  /**
   * Remove all registered plugins (useful for testing).
   */
  clear(): void {
    this.plugins.clear();
    this.pluginSkills.clear();
  }

  /**
   * Notify all active plugins of a scene change.
   */
  async notifySceneChanged(sceneId: string | null): Promise<void> {
    const activePlugins = this.getActivePlugins();
    const notifications = activePlugins.map(async (reg) => {
      if (reg.plugin.onSceneChanged) {
        try {
          await reg.plugin.onSceneChanged(sceneId);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(
            `[PluginRegistry] Plugin ${reg.plugin.id} onSceneChanged error:`,
            message
          );
        }
      }
    });
    await Promise.allSettled(notifications);
  }

  // -------------------------------------------------------------------------
  // Plugin Skills (AI Harness)
  // -------------------------------------------------------------------------

  /**
   * Get skills for a specific plugin.
   */
  getPluginSkills(pluginId: string): PluginSkill[] {
    return this.pluginSkills.get(pluginId) ?? [];
  }

  /**
   * Get all skills from all active plugins, with plugin ID context.
   */
  getAllSkills(): Array<{ pluginId: string; skill: PluginSkill }> {
    const result: Array<{ pluginId: string; skill: PluginSkill }> = [];
    for (const [pluginId, skills] of this.pluginSkills.entries()) {
      // Only include skills from active plugins
      const reg = this.plugins.get(pluginId);
      if (reg?.status !== 'active') continue;
      for (const skill of skills) {
        result.push({ pluginId, skill });
      }
    }
    return result;
  }

  /**
   * Convert all plugin skills to ToolDefinition format for the ToolRegistry.
   * Tool names are namespaced as: plugin:<pluginId>:<skillId>
   *
   * Each tool handler delegates to the plugin's PluginHost by invoking the skill.
   * The caller provides a skillHandler factory that receives (pluginId, skillId, params)
   * and returns the OperationResult — this keeps the registry decoupled from execution.
   */
  getSkillsAsToolDefinitions(
    skillHandler: (pluginId: string, skillId: string, params: Record<string, unknown>) => Promise<import('../../shared/types/tool-registry.types').OperationResult>
  ): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    for (const { pluginId, skill } of this.getAllSkills()) {
      const toolName = `plugin:${pluginId}:${skill.id}`;
      tools.push({
        name: toolName,
        description: `[${pluginId}] ${skill.description}`,
        inputSchema: skill.inputSchema,
        handler: (params: Record<string, unknown>) =>
          skillHandler(pluginId, skill.id, params),
      });
    }
    return tools;
  }

  // -------------------------------------------------------------------------
  // Missing-plugin discovery
  // -------------------------------------------------------------------------

  /**
   * Return plugins referenced by tracks in the given project but not
   * registered on this machine. Drives the missing-plugins banner on
   * project open and the auto-mute decision for runtime-required tracks.
   *
   * Considers both the `tracks` table (synth / MIDI tracks) and the
   * `audio_tracks` table (baked audio tracks). A plugin counts as
   * "registered" if it appears in this registry regardless of enabled
   * state — a disabled plugin is installed, just switched off.
   */
  getMissingPluginsForProject(db: Database.Database, projectId: string): MissingPluginReport[] {
    const reports = new Map<string, MissingPluginReport>();

    const trackRows = db
      .prepare<[string]>(
        `SELECT id, plugin_id, plugin_requires_runtime
         FROM tracks
         WHERE project_id = ? AND plugin_id IS NOT NULL`
      )
      .all(projectId) as Array<{ id: string; plugin_id: string; plugin_requires_runtime: number }>;

    for (const row of trackRows) {
      if (this.plugins.has(row.plugin_id)) continue;
      const existing = reports.get(row.plugin_id);
      if (existing) {
        existing.trackIds.push(row.id);
        if (row.plugin_requires_runtime === 1) existing.requiresRuntime = true;
      } else {
        reports.set(row.plugin_id, {
          pluginId: row.plugin_id,
          requiresRuntime: row.plugin_requires_runtime === 1,
          trackIds: [row.id],
          audioTrackIds: [],
        });
      }
    }

    const audioRows = db
      .prepare<[string]>(
        `SELECT id, plugin_id, plugin_requires_runtime
         FROM audio_tracks
         WHERE project_id = ? AND plugin_id IS NOT NULL`
      )
      .all(projectId) as Array<{ id: string; plugin_id: string; plugin_requires_runtime: number }>;

    for (const row of audioRows) {
      if (this.plugins.has(row.plugin_id)) continue;
      const existing = reports.get(row.plugin_id);
      if (existing) {
        existing.audioTrackIds.push(row.id);
        if (row.plugin_requires_runtime === 1) existing.requiresRuntime = true;
      } else {
        reports.set(row.plugin_id, {
          pluginId: row.plugin_id,
          requiresRuntime: row.plugin_requires_runtime === 1,
          trackIds: [],
          audioTrackIds: [row.id],
        });
      }
    }

    return Array.from(reports.values());
  }

  /**
   * Return sorted array of all registrations.
   */
  private getSortedPlugins(): PluginRegistration[] {
    return Array.from(this.plugins.values()).sort(
      (a, b) => a.sortOrder - b.sortOrder
    );
  }
}
