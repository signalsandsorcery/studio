import { CORE_PLANNING_READ_TOOLS } from '../../tools/tool-core-classification';
import { getCurrentCoreProject } from '../core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard } from '../core-operation-guard';
import { guardToolExecutionResult, type ToolExecutionPolicy } from '../tool-execution-policy';
import {
  PluginError,
  type PluginTransportState,
  type PluginTrackLevel,
  type LLMGenerationRequest,
  type LLMGenerationResult,
  type LLMToolUseRequest,
  type LLMToolUseResponse,
  type PluginPresetData,
  type AgentSkillMetadata,
  type AgentSkillManifest,
  type PluginAppTool,
  type PluginAppToolResult,
  type PluginTrackHandle,
  type UnsubscribeFn,
  type SamplePackPublicInfo,
  type HostCapabilities,
} from '../../../shared/types/plugin-sdk.types';
import { LLMService } from '../llm-service';
import { resolveModelId } from '../../config/llm-models';
import { toPosixPath } from '../../../shared/paths';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { canAnythingSound, noteObservedLevels, takeQuietProbe } from '../../../audio-engine/sound-activity';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Fire anonymous analytics without dragging `electron-store` (a transitive
 * dependency of `analytics.ts`) into this module's load graph. A top-level
 * import breaks plugin-host test suites that don't mock electron-store, since
 * `atomically` fails to initialise under jsdom at import time. Lazy-require +
 * swallow — telemetry must never affect generation. Same rationale as the
 * lazy `require('electron')` in getCliPaths below.
 */
/**
 * [MeterDiag] dead-meter diagnostic in getTrackLevels. Off by default — the
 * probe fires on a ~30Hz polled path and logged unconditionally forever once
 * per throttle window; set DEBUG_METER_DIAG=1 to re-enable when chasing meter
 * attribution (same convention as DEBUG_TRACK_ID / DEBUG_ENGINE_STATE).
 * Throttle is per plugin host so one busy plugin can't starve the others' lines.
 */
const DEBUG_METER_DIAG = process.env.DEBUG_METER_DIAG === '1' || process.env.DEBUG_METER_DIAG === 'true';
const lastMeterDiagAtByPlugin = new Map<string, number>();

function fireAnalytics(call: (a: typeof import('../analytics')) => void): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    call(require('../analytics') as typeof import('../analytics'));
  } catch {
    // analytics is best-effort; never let it break generation
  }
}

/**
 * Host-environment service methods for PluginHostImpl, extracted as a mixin from
 * plugin-host-impl.ts (god-file split W8): transport-state, LLM generation,
 * CLI/bundled-resource/sample-pack paths, deck control, the app-tool bridge
 * (listAppTools/executeAppTool — the agent-discovery surface), mutation seq,
 * agent skills, and preset lookup/classification. Reaches shared state +
 * helpers via the protected/public members on PluginHostImplCore.
 */
export function HostServiceMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async getTransportState(): Promise<PluginTransportState> {
    const engine = await this.getEngine();
    const stateResult = await engine.transportGetState();

    if (!stateResult.ok || !stateResult.data) {
      return {
        isPlaying: false,
        isPaused: false,
        bpm: 120,
        position: 0,
        timeSignature: '4/4',
      };
    }

    const state = stateResult.data;
    return {
      isPlaying: state.isPlaying,
      isPaused: state.isPaused,
      bpm: state.bpm,
      position: state.position,
      timeSignature: `${state.timeSignatureNumerator}/${state.timeSignatureDenominator}`,
    };
  }

  /**
   * Mono peak levels for the tracks THIS plugin owns. Drives the cosmetic
   * per-track strip meters. The engine read is coalesced at the bridge, so a
   * busy engine returns a stale snapshot rather than backing up — playback
   * always wins over the GUI. We scope to ownedTrackIds (same per-plugin
   * ownership filter the rest of the host uses); never leak other plugins'
   * tracks. Returns [] when the engine is unavailable or has no answer yet.
   */
  async getTrackLevels(): Promise<PluginTrackLevel[]> {
    // S-238 item 4(i): nothing can sound (no deck, arrangement, preview, input monitoring / recording,
    // open instrument window — see sound-activity.ts) → no engine call, except one shared safety-net
    // read a second. 10-04: ~85% of the slow meter reads came at project load, before the first Play.
    if (!canAnythingSound() && !takeQuietProbe()) return [];
    const engine = await this.getEngine();
    const result = await engine.getAllTrackLevels();

    if (!result.ok || !result.data) {
      return [];
    }
    noteObservedLevels(result.data.tracks);

    const owned = result.data.tracks.filter((t) => this.ownedTrackIds.has(t.trackId));

    // [MeterDiag] Throttled (~1/2.5s per plugin) ground-truth for the dead-meter
    // bug: splits the two failure modes — an owned track the engine returns NO
    // level for (engine/meter side) vs a level that exists but the renderer looks
    // up by a different id (renderer side). Lists each owned-without-level engine
    // id → its dbId so we can see EXACTLY which tracks fall out and why.
    const nowMs = Date.now();
    if (DEBUG_METER_DIAG && nowMs - (lastMeterDiagAtByPlugin.get(this.pluginId) ?? 0) > 2500) {
      lastMeterDiagAtByPlugin.set(this.pluginId, nowMs);
      const leveledIds = new Set(result.data.tracks.map((t) => t.trackId));
      const ownedNoLevel = Array.from(this.ownedTrackIds).filter((id) => !leveledIds.has(id));
      console.log(
        `[MeterDiag:${this.pluginId}] owned=${this.ownedTrackIds.size} engineLevels=${result.data.tracks.length} ` +
          `ownedWithLevel=${owned.length} ownedWithoutLevel=${ownedNoLevel.length}` +
          (ownedNoLevel.length > 0
            ? ` missing=[${ownedNoLevel.map((id) => `${id}→${this.engineIdToDbId.get(id)?.slice(0, 8) ?? '?'}`).join(', ')}]`
            : '') +
          ` ownedIds=[${Array.from(this.ownedTrackIds).slice(0, 20).join(',')}]` +
          ` levelIds=[${result.data.tracks.map((t) => t.trackId).slice(0, 20).join(',')}]`,
      );
    }

    return owned;
  }

  // -------------------------------------------------------------------------
  // LLM Access
  // -------------------------------------------------------------------------

  async generateWithLLM(request: LLMGenerationRequest): Promise<LLMGenerationResult> {
    this.assertCapability('requiresLLM');
    const llm = LLMService.getInstance();
    if (!llm.isAvailable()) {
      throw new PluginError('LLM_UNAVAILABLE', 'LLM service is not available');
    }

    // Auto-prefix user prompt with musical context unless opted out
    let userPrompt = request.user;
    if (!request.skipContextPrefix) {
      try {
        const ctx = await this.getMusicalContext();
        const chordSummary = ctx.chordProgression.length > 0
          ? ctx.chordProgression.map(
              (c: { symbol: string; startQn: number; endQn: number }) =>
                `${c.symbol} (beat ${c.startQn}-${c.endQn})`
            ).join(', ')
          : 'none';

        // Total qn = bars × the scene meter's qn-per-bar (Migration 078;
        // fractional-safe). The legacy `bars * 4` contradicted the
        // timeSignature label on this very line for non-4/4 scenes.
        const ctxQnPerBar =
          tryParseTimeSignature(ctx.timeSignature)?.quarterNotesPerBar ?? 4;
        const contextLines = [
          `Musical Context:`,
          `- Key: ${ctx.key} ${ctx.mode}`,
          `- BPM: ${ctx.bpm}`,
          `- Time Signature: ${ctx.timeSignature}`,
          `- Bars: ${ctx.bars}`,
          `- Genre: ${ctx.genre ?? 'unspecified'}`,
          `- Chord Progression: ${chordSummary}`,
          `- Total clip length: ${ctx.bars * ctxQnPerBar} quarter-note beats (${ctx.bars} bars of ${ctx.timeSignature})`,
        ];
        // The scene contract carries the user's high-level intent
        // ("dark psytrance, claustrophobic") which the chord progression
        // alone can't communicate. Inject it as a top-level block so the
        // LLM sees it before the per-track instructions.
        if (ctx.contractPrompt && ctx.contractPrompt.trim().length > 0) {
          contextLines.push(`- Scene Contract: ${ctx.contractPrompt.trim()}`);
        }

        // Band-groove digest (bias-only): shared accents/rests derived fresh
        // from the scene's current tracks so every generation can land stabs
        // together. Own try/catch — a digest failure must degrade to "no
        // digest", never take the whole Musical Context prefix down with it.
        if (this.projectId && this.activeSceneId) {
          try {
            // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
            throw new LegacyDatabaseRetiredError('host-services: the music DB rows');
          } catch {
            // optional context — never block generation
          }
        }
        contextLines.push(``);

        userPrompt = contextLines.join('\n') + userPrompt;
      } catch (error: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to prefix musical context:`, error);
        // Continue without context — don't block generation
      }
    }

    // Anonymous generation analytics, tagged by plugin id so GA4 can break
    // down generation volume per generator (drum / instrument / synth). Fire-
    // and-forget; never affects the generation result.
    const genStartedAt = Date.now();
    fireAnalytics((a) => a.trackGenerationStarted(this.pluginId));

    try {
      const content = await llm.generate(
        { system: request.system, user: userPrompt },
        undefined,
        { thinkingLevel: request.thinkingLevel, maxTokens: request.maxTokens },
      );

      fireAnalytics((a) => a.trackGenerationCompleted(this.pluginId, Date.now() - genStartedAt));
      return {
        content,
        tokensUsed: 0, // Token tracking not available at this level
        model: resolveModelId(undefined),
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      fireAnalytics((a) =>
        a.trackGenerationFailed(this.pluginId, error instanceof Error ? error.name : 'exception')
      );
      if (msg.includes('daily_limit_exceeded') || msg.includes('Daily token quota')) {
        throw new PluginError('LLM_BUDGET_EXCEEDED', msg);
      }
      if (msg.includes('Authentication') || msg.includes('log in')) {
        throw new PluginError('NOT_AUTHENTICATED', msg);
      }
      throw new PluginError('LLM_UNAVAILABLE', `LLM generation failed: ${msg}`);
    }
  }

  async generateWithLLMTools(request: LLMToolUseRequest): Promise<LLMToolUseResponse> {
    this.assertCapability('requiresLLM');
    const llm = LLMService.getInstance();
    if (!llm.isAvailable()) {
      throw new PluginError('LLM_UNAVAILABLE', 'LLM service is not available');
    }

    try {
      return await llm.generateWithTools(request);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('daily_limit_exceeded') || msg.includes('Daily token quota')) {
        throw new PluginError('LLM_BUDGET_EXCEEDED', msg);
      }
      if (msg.includes('monthly_limit_exceeded') || msg.includes('Monthly token quota')) {
        throw new PluginError('LLM_BUDGET_EXCEEDED', msg);
      }
      if (msg.includes('Authentication') || msg.includes('log in')) {
        throw new PluginError('NOT_AUTHENTICATED', msg);
      }
      throw new PluginError('LLM_UNAVAILABLE', `LLM tool-use generation failed: ${msg}`);
    }
  }

  async isLLMAvailable(): Promise<boolean> {
    return LLMService.getInstance().isAvailable();
  }

  getCliPaths(): { appExe: string; cliEntry: string } | null {
    // Lazy-import electron + node:path to keep this file decoupled from a
    // top-level electron import (it already imports electron via other paths,
    // but this method may run early during plugin activation in tests where
    // electron is mocked). The runtime cost is negligible.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as {
        app?: { getPath: (n: string) => string; isPackaged: boolean; getAppPath: () => string };
      };
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path = require('node:path') as {
        join: (...segments: string[]) => string;
        resolve: (...segments: string[]) => string;
      };
      if (!electron.app) return null;
      const appExe = electron.app.getPath('exe');
      let cliEntry: string;
      if (electron.app.isPackaged) {
        cliEntry = path.join(
          (process as NodeJS.Process & { resourcesPath: string }).resourcesPath,
          'app.asar',
          'dist',
          'cli',
          'sas.js',
        );
      } else {
        // In dev `app.getAppPath()` resolves to `<projectRoot>/dist/main` (the
        // compiled main process directory), not the project root. Going up two
        // levels lands at the project root where `dist/cli/sas.js` lives.
        // Mirrors the pattern in `engine-preset-installer.ts`.
        const projectRoot = path.resolve(electron.app.getAppPath(), '..', '..');
        cliEntry = path.join(projectRoot, 'dist', 'cli', 'sas.js');
      }
      return { appExe, cliEntry };
    } catch {
      return null;
    }
  }

  async getBundledResourcePath(name: string): Promise<string | null> {
    // Lazy-import electron + node:path to keep behavior consistent with
    // getCliPaths above — both methods may run in tests where electron is
    // mocked, and either should return null cleanly rather than throwing.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as {
        app?: { isPackaged: boolean; getAppPath: () => string };
      };
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path = require('node:path') as {
        join: (...segments: string[]) => string;
        resolve: (...segments: string[]) => string;
      };
      if (!electron.app) return null;
      if (electron.app.isPackaged) {
        return path.join(
          (process as NodeJS.Process & { resourcesPath: string }).resourcesPath,
          name,
        );
      }
      // In dev `app.getAppPath()` resolves to `<projectRoot>/dist/main`
      // (the compiled main process directory). Going up two levels lands
      // at the project root where `resources/<name>` lives. Mirrors
      // getCliPaths above.
      const projectRoot = path.resolve(electron.app.getAppPath(), '..', '..');
      return path.join(projectRoot, 'resources', name);
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Sample Pack Distribution (since SDK 2.7.0)
  //
  // Versioned packs (drums, instruments) live under <userData>/samples/.
  // Plugins call these to decide between rendering their normal UI vs the
  // download CTA. PackDownloadService owns the actual fetch + atomic install.
  // -------------------------------------------------------------------------

  async getSamplePackRoot(packId: string): Promise<string | null> {
    try {
      const { PackDownloadService } = await import('../pack-download-service');
      const isCurrent = await PackDownloadService.isCurrent(packId);
      if (!isCurrent) return null;
      const root = PackDownloadService.getSampleRoot(packId);
      // Forward-slash shape on every OS — plugins compare these roots against
      // listAudioFiles results with plain string ops (see toPosixPath).
      return root ? toPosixPath(root) : root;
    } catch {
      return null;
    }
  }

  async isSamplePackCurrent(packId: string): Promise<boolean> {
    try {
      const { PackDownloadService } = await import('../pack-download-service');
      return await PackDownloadService.isCurrent(packId);
    } catch {
      return false;
    }
  }

  async getSamplePackInstalledVersion(packId: string): Promise<string | null> {
    try {
      const { PackDownloadService } = await import('../pack-download-service');
      return await PackDownloadService.getInstalledVersion(packId);
    } catch {
      return null;
    }
  }

  async getSamplePackInfo(packId: string): Promise<SamplePackPublicInfo | null> {
    // Canonical display copy comes from the SAME registry the host downloads +
    // version-checks against (sample-packs.ts via PackDownloadService), so the
    // download CTA never drifts from the shipped bundle. Plugins keep a static
    // fallback for older hosts; this is the live source.
    try {
      const { PackDownloadService } = await import('../pack-download-service');
      const pack = PackDownloadService.getAvailablePacks().find((p) => p.packId === packId);
      if (!pack) return null;
      const small = pack.variants?.small;
      return {
        packId: pack.packId,
        displayName: pack.displayName,
        description: pack.description,
        sizeBytes: pack.sizeBytes,
        installedSizeBytes: pack.installedSizeBytes,
        variants: {
          large: { sizeBytes: pack.sizeBytes, installedSizeBytes: pack.installedSizeBytes },
          // Only advertise a small variant that's actually published (size > 0).
          ...(small && small.sizeBytes > 0
            ? { small: { sizeBytes: small.sizeBytes, installedSizeBytes: small.installedSizeBytes } }
            : {}),
        },
      };
    } catch {
      return null;
    }
  }

  async startSamplePackDownload(
    packId: string,
    variant?: 'small' | 'large'
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const { PackDownloadService } = await import('../pack-download-service');
      const { BrowserWindow } = await import('electron');
      // Plugins run in the renderer (see renderer-plugin-host, which bridges to
      // the pack IPC), so this main path is rarely hit; pass the first window
      // so progress can still broadcast. PackDownloadService tolerates null.
      const win = BrowserWindow.getAllWindows()[0] ?? null;
      return await PackDownloadService.startDownload(packId, win, variant);
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  onSamplePackProgress(
    _packId: string,
    _listener: (progress: { packId?: string; status: string; progress: number; message?: string }) => void
  ): UnsubscribeFn {
    // Renderer-context subscription: plugins subscribe via the renderer host,
    // which bridges to the pack progress IPC. No-op here — main has no UI
    // subscribers (mirrors onInputDeviceChange).
    return (): void => { /* no-op */ };
  }

  // --- User-imported sample packs (since SDK 2.20.0) ---

  async getUserSampleRoots(kind: 'drums' | 'instruments'): Promise<string[]> {
    try {
      const { UserSampleLibraryService } = await import('../user-sample-library-service');
      const roots = await UserSampleLibraryService.getPackRoots(kind);
      return roots.map((r) => toPosixPath(r));
    } catch {
      return [];
    }
  }

  openSampleImportWizard(_kind: 'drums' | 'instruments' | 'loops'): void {
    // The wizard is an app-level modal owned by the workstation renderer; the
    // renderer host dispatches the open event. Main-hosted callers have no UI
    // — no-op (mirrors onSamplePackProgress).
  }

  // --- Deck playback (SDK 2.9.0) ---
  // Deck control is a renderer-host capability (the recorder and other
  // playback-driven plugins run in the renderer and bridge to the deck IPC,
  // where PlaybackRuleEngine enforces the rules). The main host deliberately
  // does NOT drive the decks directly — doing so would bypass that rule prep —
  // so these report unavailable / no-op rather than calling the engine raw.
  async deckPlay(
    _deckId: string,
    _contentId?: string,
    _contentType?: 'scene' | 'transition'
  ): Promise<{ success: boolean; error?: string; code?: string }> {
    return { success: false, error: 'Deck control is only available to renderer-hosted plugins' };
  }

  async deckStop(_deckId: string): Promise<{ success: boolean; error?: string }> {
    return { success: false, error: 'Deck control is only available to renderer-hosted plugins' };
  }

  onDeckStateChanged(
    _listener: (event: { deckId: string; property: string; value: unknown }) => void
  ): UnsubscribeFn {
    return (): void => { /* no-op — see deckPlay note */ };
  }

  onAllDecksStopped(_listener: () => void): UnsubscribeFn {
    return (): void => { /* no-op — see deckPlay note */ };
  }

  // -------------------------------------------------------------------------
  // App Tool Bridge (since SDK 1.3.0)
  //
  // Plugins (chat-panel, future agentic plugins) call these to reach the
  // full in-process tool surface external AI agents use. Every mutation
  // flows through ToolRegistry.execute() which broadcasts domain events
  // and mutations back to the UI automatically.
  // -------------------------------------------------------------------------

  async listAppTools(opts?: {
    scope?: 'scene' | 'project';
    includeDeferred?: boolean;
  }): Promise<PluginAppTool[]> {
    // Dynamic import avoids a top-level dep chain (tool-registry →
    // project-binding-service → electron-store) that breaks Jest's module
    // loader for unrelated plugin-host-impl tests.
    //
    // Mirrors `/api/v1/actions` exactly: default filter excludes deferred
    // tools (progressive disclosure), opt-in via includeDeferred. Scope
    // is optional and identical to the API's `?scope=` query param. So
    // the chat-plugin (this path) and external CLI agents (the API path)
    // return identical sets when given identical filters — see
    // `tool-surface-parity.test.ts` for the regression guard.
    const { ToolRegistry } = await import('../tool-registry');
    const infos = ToolRegistry.getInstance().listTools({
      scope: opts?.scope,
      includeDeferred: opts?.includeDeferred,
    });
    return infos.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      scope: t.scope,
      irreversible: t.irreversible,
    }));
  }

  /** Re-read N7: the run id a plugin passes counts only on a core project and only when it is a valid run id. */
  async executeAppTool(
    name: string,
    params: Record<string, unknown>,
    // S-487 (L5 S4, mgmt ruling on red team S2): `runId` names the agent turn this call belongs to, so on a core
    // project the turn's intents undo as ONE step (`plan:<runId>`). Host side only: the SDK's `executeAppTool` opts
    // and the chat plugin's per-turn id are a follow-up (sas-plugin-sdk + sas-chat-plugin).
    opts?: { provenance?: 'agent' | 'user'; runId?: string }
  ): Promise<PluginAppToolResult> {
    const entryGuard = getCurrentCoreProject() && CORE_PLANNING_READ_TOOLS.has(name)
      ? composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The original plugin read project was closed or reopened.')) : undefined;
    const { ToolRegistry, getCurrentExecuteContext } = await import('../tool-registry');
    try { entryGuard?.(); } catch (err) {
      return { success: false, action: name, error: 'CORE_READ_CANCELLED', message: err instanceof Error ? err.message : String(err) };
    }
    const registry = ToolRegistry.getInstance();
    const def = registry.get(name);
    if (!def) {
      return {
        success: false,
        action: name,
        message: `Unknown tool: ${name}`,
        error: `Tool "${name}" is not registered`,
      };
    }

    // Scene-scoped tools tagged with autoBindSceneId always operate on the
    // currently-active scene. We OVERRIDE any caller-supplied sceneId so a
    // scene-bound plugin (chat panel) can't accidentally target another
    // scene. Scene-navigation tools (scene_create, scene_activate, etc.)
    // are NOT auto-bound — they need the caller to choose the target.
    let effectiveParams = params;
    if (def.scope === 'scene' && def.autoBindSceneId === true) {
      const { projectBindingService } = await import(
        '../../../music-engine/services/project-binding-service'
      );
      const activeSceneId = projectBindingService.getCurrentProject()?.activeSceneId;
      if (activeSceneId) {
        effectiveParams = { ...params, sceneId: activeSceneId };
      }
    }

    // Thread provenance into the registry so domain events emitted by this
    // call carry the right actor ('agent' from the chat plugin's loop).
    // Undefined keeps today's behavior — registry inherits/defaults 'system'.
    // S-387: the plugin is the participant (`plugin:<id>`, surface 'plugin'); its kind follows the provenance it
    // passed, so legacy provenance is unchanged ('agent' / 'user', and 'system' when it passed none). A call with no
    // provenance made INSIDE another execute (a plugin skill handler) still inherits that call's actor and intent.
    const inheritsContext = opts?.provenance === undefined && getCurrentExecuteContext() !== undefined;
    let executionPolicy: ToolExecutionPolicy | undefined;
    const onPolicy = (policy: ToolExecutionPolicy): void => { executionPolicy = policy; };
    let result = await registry.execute(
      name,
      effectiveParams,
      inheritsContext
        ? { onPolicy }
        : {
            onPolicy,
            ...(opts?.provenance ? { provenance: opts.provenance } : {}),
            actor: {
              participantId: `plugin:${this.pluginId}`,
              kind: opts?.provenance === 'agent' ? 'agent' : opts?.provenance === 'user' ? 'human' : 'system',
              surface: 'plugin',
              verified: true,
              // Re-read N7: honoured only on a core project and only as a valid run id (run-recorder's grammar).
              ...(coreRunId(opts?.runId) !== undefined ? { runId: coreRunId(opts?.runId) } : {}),
            },
          }
    );

    result = guardToolExecutionResult(result, executionPolicy);

    // Broadcast on the same channel `/api/v1/execute` uses so the renderer's
    // debounced reload fires whether an agent mutation came in over HTTP or
    // through the in-process path. Resolves C-1(b) / C-14 from
    // docs/chat-cli-architecture.md. Tools declared `readOnly` are exempt:
    // the debounce does NOT make their broadcast free — a reload is a full
    // scene/track refetch + plugin re-adoption + no-op engine writes that
    // schedule project saves, and polled read-only calls (60s apart) never
    // coalesce (2026-08-14 lag investigation).
    if (executionPolicy?.reloadsUi ?? registry.reloadsUi(name)) {
      const { broadcastMutation } = await import('../mutation-broadcaster');
      executionPolicy?.assertCurrent();
      broadcastMutation('tool-executed', {
        action: name,
        result,
        timestamp: Date.now(),
      });
    }

    return {
      success: result.success,
      action: result.action,
      message: result.message,
      error: result.error,
      data: result,
    };
  }

  /**
   * Import a source track from another scene into the active scene, delegating
   * to the `import_track_from_scene` tool (so the harmonic/length gate, atomic
   * copy, and mutation broadcast are all shared with the agent/CLI path). The
   * host binds the destination (active scene) and the owning plugin id.
   * @since SDK 2.13.0
   */
  async importTrack(opts: { sourceSceneId: string; sourceTrackId: string }): Promise<PluginTrackHandle> {
    const res = await this.executeAppTool('import_track_from_scene', {
      sourceSceneId: opts.sourceSceneId,
      trackId: opts.sourceTrackId,
      destSceneId: this.activeSceneId ?? undefined,
      pluginId: this.pluginId,
    });
    if (!res.success) {
      throw new PluginError('ENGINE_ERROR', res.error ?? res.message ?? 'Track import failed');
    }
    const changes = ((res.data as { changes?: Record<string, unknown> } | undefined)?.changes) ?? {};
    return {
      id: String(changes.trackId ?? ''),
      dbId: String(changes.trackDbId ?? ''),
      name: String(changes.displayName ?? ''),
      role: changes.role ? String(changes.role) : undefined,
    };
  }

  // -------------------------------------------------------------------------
  // Mutation Sequence (since SDK 2.6.0)
  // -------------------------------------------------------------------------

  /**
   * Monotonic counter that increments on every `broadcastMutation` call.
   * Use as a cache key for derived state — when it doesn't change, your
   * cached value is still valid. See `mutation-broadcaster.ts` for the
   * source of truth.
   */
  getMutationSeq(): number {
    // Lazy require to keep this class free of an eager import on the
    // broadcaster module (matches the existing pattern in executeAppTool).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getMutationSeq } = require('../mutation-broadcaster') as {
      getMutationSeq: () => number;
    };
    return getMutationSeq();
  }

  /**
   * S-522 (SDK 3.26.0): the host capability snapshot (host-capabilities.ts), the renderer host's first pull; later
   * snapshots arrive through the `hostCapabilitiesChanged` subscription. `isSupported` and
   * `onHostCapabilitiesChanged` are the renderer host's own (synchronous, over its cached snapshot).
   */
  getHostCapabilities(): HostCapabilities {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { currentHostCapabilities } = require('../host-capabilities') as typeof import('../host-capabilities');
    return currentHostCapabilities();
  }

  // -------------------------------------------------------------------------
  // Agent Skills (since SDK 2.5.0)
  // -------------------------------------------------------------------------

  async listAgentSkills(): Promise<AgentSkillMetadata[]> {
    const { getSharedSkillLoader } = await import('../skill-loader');
    const loader = await getSharedSkillLoader();
    return loader.listSkills();
  }

  async readAgentSkill(name: string): Promise<AgentSkillManifest | null> {
    const { getSharedSkillLoader } = await import('../skill-loader');
    const loader = await getSharedSkillLoader();
    return loader.readSkill(name);
  }

  // -------------------------------------------------------------------------
  // Preset System
  // -------------------------------------------------------------------------

  async getPresetCategories(pluginName: string): Promise<string[]> {
    if (pluginName.toLowerCase().includes('surge')) {
      const { OFFICIAL_PRESET_CATEGORIES } = await import('../../../music-engine/constants/preset-categories');
      return [...OFFICIAL_PRESET_CATEGORIES];
    }
    return [];
  }

  async getRandomPreset(category: string): Promise<PluginPresetData | null> {
    const [{ randomPreset }, { enginePresetService }] = await Promise.all([
      import('../plugin-preset-lookup'),
      import('../../../music-engine/services/engine-preset-service'),
    ]);
    return randomPreset(enginePresetService, category);
  }

  async getPresetByName(category: string, name: string): Promise<PluginPresetData | null> {
    const [{ presetByName }, { enginePresetService }] = await Promise.all([
      import('../plugin-preset-lookup'),
      import('../../../music-engine/services/engine-preset-service'),
    ]);
    return presetByName(enginePresetService, category, name);
  }

  async classifyPresetCategory(description: string): Promise<string> {
    const desc = description.toLowerCase();
    // Order matters: instrument names before playing-style words (stab, chord, etc.)
    if (/kick/.test(desc)) return 'Kicks';
    if (/snare/.test(desc)) return 'Snares';
    if (/hat|hi-hat|hihat/.test(desc)) return 'Hats';
    if (/808/.test(desc)) return '808s';
    if (/drum|perc|cymbal/.test(desc)) return 'Percussion';
    if (/bass|sub/.test(desc)) return 'Basses';
    if (/piano/.test(desc)) return 'Pianos';
    if (/organ/.test(desc)) return 'Organs';
    if (/guitar/.test(desc)) return 'Guitars';
    if (/brass/.test(desc)) return 'Brass';
    if (/string/.test(desc)) return 'Strings';
    if (/wind|flute/.test(desc)) return 'Winds';
    if (/bell/.test(desc)) return 'Bells';
    if (/mallet/.test(desc)) return 'Mallets';
    if (/vocal|voice/.test(desc)) return 'Vocals';
    if (/pad|ambient|lush|warm/.test(desc)) return 'Pads';
    if (/atmosphere/.test(desc)) return 'Atmospheres';
    if (/drone/.test(desc)) return 'Drones';
    if (/soundscape/.test(desc)) return 'Soundscapes';
    if (/pluck|stab/.test(desc)) return 'Plucks';
    if (/key|chord|harmony/.test(desc)) return 'Keys';
    if (/fx|effect|riser|sweep|impact/.test(desc)) return 'FX';
    if (/lead|melody|solo/.test(desc)) return 'Synths';
    if (/arp|sequence|pattern|rhythm/.test(desc)) return 'Synths';
    return 'Synths';
  }
  };
}

/** S-487 (re-read N7): `opts.runId` from a plugin, when a core project is open and it is a valid run id. */
function coreRunId(runId: unknown): string | undefined {
  if (typeof runId !== 'string' || runId === '') return undefined;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isCoreProjectOpen } = require('../core-project-state') as typeof import('../core-project-state');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isValidRunId } = require('../run-recorder') as typeof import('../run-recorder');
  return isCoreProjectOpen() && isValidRunId(runId) ? runId : undefined;
}
