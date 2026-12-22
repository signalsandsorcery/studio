import { CORE_PLANNING_READ_TOOLS } from '../tools/tool-core-classification';
import { currentBindingRevision, getCurrentCoreProject } from '../services/core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard } from '../services/core-operation-guard';
import type { ToolExecutionPolicy } from '../services/tool-registry';
/** These core reads take no part in the IPC's join of running calls. Registry owns explicit-key retries. */
async function executeCorePlanningRead(method: string, params: Record<string, unknown>): Promise<unknown> {
  const guard = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The original IPC read project was closed or reopened.'));
  try {
    return await runInCoreOperationGuard(guard, async () => {
      guard();
      const { ToolRegistry } = await import('../services/tool-registry');
      guard();
      let policy: ToolExecutionPolicy | undefined;
      const result = await ToolRegistry.getInstance().execute(method, params || {}, { onPolicy: p => { policy = p; } });
      guard(); policy?.assertCurrent();
      return { success: true, result };
    });
  } catch (err) {
    return { success: true, result: { success: false, action: method, error: 'CORE_READ_CANCELLED', message: err instanceof Error ? err.message : String(err) } };
  }
}
import { ipcMain } from 'electron';

/**
 * Tool Registry + MCP IPC handlers (tools:* and mcp:*). tools:execute/list route
 * through ToolRegistry (the in-process replacement for the MCP child process);
 * mcp:* are the legacy MCP-compat shims (start/stop/status/execute/tool-mapping
 * reports). All collaborators are loaded via dynamic import. Extracted verbatim
 * from ipc.ts (god-file split W8); relative import paths bumped one level.
 */

// Helper: the generation error used to go to the track's DB row (TrackInput's error icon). That row was the retired music
// DB's (D-672), whose write threw into a warning: nothing is persisted. Exported for tests
// (tools-mcp-error-persistence.test.ts).
export async function persistTrackGenerationError(_params: Record<string, unknown>, _errorMsg: string): Promise<void> {
  return;
}

// Only join a matching in-flight take mutation. A settled approval or
// deletion result is never proof of a new attempt, even in the same window.
const pendingTakes = new Map<string, Promise<unknown>>();
function isTakeMutation(method: string): boolean {
  return method === 'recording_audio_delete' || method === 'recording_session_retire';
}

function executeTake(event: Electron.IpcMainInvokeEvent, method: string, params: Record<string, unknown>, requestId?: string): Promise<unknown> {
  const revision = currentBindingRevision();
  const key = JSON.stringify([revision, event?.sender?.id, event?.processId, event?.frameId, method, requestId, params]);
  const pending = pendingTakes.get(key);
  if (pending) return pending;
  const run = async (): Promise<unknown> => {
    try {
      const { ToolRegistry } = await import('../services/tool-registry');
      if (revision !== currentBindingRevision()) {
        return { success: true, result: { success: false, action: method, error: 'RECORDING_PROJECT_CHANGED',
          message: 'The recording project changed. Nothing was sent.' } };
      }
      const registry = ToolRegistry.getInstance();
      const result = await registry.execute(method, params || {});
      // An acknowledgement still belongs to its caller, never to the new UI.
      if (result.success && registry.reloadsUi(method) && revision === currentBindingRevision()) {
        const { broadcastMutation } = await import('../services/mutation-broadcaster');
        if (revision === currentBindingRevision()) broadcastMutation('tool-executed', { action: method, result, timestamp: Date.now() });
      }
      return { success: true, result };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      pendingTakes.delete(key);
    }
  };
  const task = run();
  pendingTakes.set(key, task);
  return task;
}

export function registerToolsMcpHandlers(): void {
  // ========================================================================
  // Tool Registry handlers (replaces MCP child process)
  // ========================================================================

  ipcMain.handle('tools:execute', async (_event, method: string, params: Record<string, unknown>, requestId?: string) => {
    if (isTakeMutation(method)) return executeTake(_event, method, params, requestId);
    if (getCurrentCoreProject() && CORE_PLANNING_READ_TOOLS.has(method)) return executeCorePlanningRead(method, params);
    try {
      const reqId = requestId || `ipc-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

      // An identical call that is still running is joined; nothing finished is answered again
      // (ipc-duplicate-prevention.ts).
      const { ipcDuplicatePrevention } = await import('../ipc-duplicate-prevention');
      const { ToolRegistry: Registry } = await import('../services/tool-registry');
      const kind = { readOnly: Registry.getInstance().isReadOnly(method) };
      const existingPromise = ipcDuplicatePrevention.getDuplicatePromise(method, params);
      if (existingPromise) {
        console.warn(`[IPC DUPLICATE] Request ID: ${reqId} - Joining the identical call still running: ${method}`);
        return existingPromise;
      }

      // Log track creation and MIDI generation for debugging
      if (method.startsWith('dsl_track_create')) {
        console.log(`[IPC TRACKING] Request ID: ${reqId} - Tool execution: ${method}`);
        console.log(`[IPC TRACKING] Params:`, JSON.stringify(params));
      }
      if (method === 'dsl_generate_midi') {
        console.log(`[IPC MIDI_GEN] Request ID: ${reqId} - dsl_generate_midi RECEIVED at IPC layer`);
        console.log(`[IPC MIDI_GEN] Params:`, JSON.stringify(params));
      }

      const executionPromise = (async () => {
        const { ToolRegistry } = await import('../services/tool-registry');
        const registry = ToolRegistry.getInstance();

        console.log(`[IPC] Request ID: ${reqId} - tools:execute: ${method}`, params);

        const result = await registry.execute(method, params || {});
        console.log(`[IPC] tools:execute success: ${method}`, result);

        // The created track's row and the generated MIDI were saved to the retired music DB (D-672) through the
        // binding service, which binds no project now and so saved nothing.

        // If MIDI generation failed, persist error to database for TrackInput error icon
        if (method === 'dsl_generate_midi' && !result.success) {
          const errorMsg = (result as { error?: string }).error || (result as { message?: string }).message || 'MIDI generation failed';
          await persistTrackGenerationError(params as Record<string, unknown>, errorMsg);
        }

        // Cross-pane reactivity: renderer-initiated tool calls (ArrangerPanel
        // is the tools-bridge consumer) must reach LoopWorkstation's debounced
        // reload the same way API-driven executes do — e.g. compose-transition
        // creating a scene in the right pane that the left pane has to show.
        // Read-only tools are exempt: ArrangerPanel polls `arranger_status`
        // every 60s, and broadcasting that poll forced a full reload +
        // plugin re-adoption + no-op volume writes + project saves each
        // minute (2026-08-14 lag investigation).
        if (result.success && registry.reloadsUi(method)) {
          const { broadcastMutation } = await import('../services/mutation-broadcaster');
          broadcastMutation('tool-executed', { action: method, result, timestamp: Date.now() });
        }

        return { success: true, result };
      })();

      ipcDuplicatePrevention.trackRequest(method, params, executionPromise, kind);

      return executionPromise;
    } catch (error) {
      console.error(`[IPC] tools:execute error: ${method}`, error);
      const errorMessage = error instanceof Error ? error.message : String(error);

      // If MIDI generation threw, persist error to database for TrackInput error icon
      if (method === 'dsl_generate_midi') {
        await persistTrackGenerationError(params as Record<string, unknown>, errorMessage);
      }

      return { success: false, error: errorMessage };
    }
  });

  ipcMain.handle('tools:list', async () => {
    try {
      const { ToolRegistry } = await import('../services/tool-registry');
      const registry = ToolRegistry.getInstance();
      const tools = registry.listTools();
      console.log(`[IPC] tools:list: ${tools.length} tools available`);
      return { success: true, tools };
    } catch (error) {
      console.error('[IPC] Failed to list tools:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // ========================================================================
  // Legacy MCP handlers — route through ToolRegistry for backward compat.
  // Will be deleted in Phase 6 along with the MCP infrastructure.
  // ========================================================================

  // Set LLM provider (still used — sets env var for gateway client)
  ipcMain.handle('mcp:set-provider', async (_event, provider: string) => {
    process.env.LLM_PROVIDER = provider;
    console.log(`LLM provider set to: ${provider}`);
    return { success: true, provider };
  });

  // Update API key — no longer needs MCP child process
  ipcMain.handle('mcp:update-api-key', async (_event, apiKey: string | undefined) => {
    try {
      if (apiKey) {
        process.env.OPENAI_API_KEY = apiKey;
      } else {
        delete process.env.OPENAI_API_KEY;
      }
      return { success: true };
    } catch (error) {
      console.error('[IPC] Error updating API key:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // mcp:execute — legacy alias that routes through ToolRegistry
  ipcMain.handle('mcp:execute', async (_event, method: string, params: Record<string, unknown>, requestId?: string) => {
    if (isTakeMutation(method)) return executeTake(_event, method, params, requestId);
    if (getCurrentCoreProject() && CORE_PLANNING_READ_TOOLS.has(method)) return executeCorePlanningRead(method, params);
    try {
      const { ToolRegistry } = await import('../services/tool-registry');
      const registry = ToolRegistry.getInstance();

      // Special case: 'tools/list' was the old MCP protocol call
      if (method === 'tools/list') {
        const tools = registry.listTools();
        return { success: true, result: tools };
      }

      const reqId = requestId || `ipc-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const { ipcDuplicatePrevention } = await import('../ipc-duplicate-prevention');

      const kind = { readOnly: registry.isReadOnly(method) };
      const existingPromise = ipcDuplicatePrevention.getDuplicatePromise(method, params);
      if (existingPromise) {
        console.warn(`[IPC DUPLICATE] Request ID: ${reqId} - Joining the identical call still running: ${method}`);
        return existingPromise;
      }

      const executionPromise = (async () => {
        console.log(`[IPC] Request ID: ${reqId} - mcp:execute (legacy) → ToolRegistry: ${method}`, params);

        const result = await registry.execute(method, params || {});

        // The created track's row was saved to the retired music DB (D-672) through the binding service, which binds
        // no project now and so saved nothing.

        return { success: true, result };
      })();

      ipcDuplicatePrevention.trackRequest(method, params, executionPromise, kind);
      return executionPromise;
    } catch (error) {
      console.error(`[IPC] mcp:execute error: ${method}`, error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // mcp:getTools — legacy alias that routes through ToolRegistry
  ipcMain.handle('mcp:getTools', async () => {
    try {
      const { ToolRegistry } = await import('../services/tool-registry');
      const registry = ToolRegistry.getInstance();
      const tools = registry.listTools();
      console.log(`[IPC] mcp:getTools (legacy) → ToolRegistry: ${tools.length} tools`);
      return { success: true, tools };
    } catch (error) {
      console.error('[IPC] Failed to get tools:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Tool validation handlers — no-op stubs (toolValidator removed with MCP)
  ipcMain.handle('mcp:getToolMismatches', async () => {
    return { success: true, mismatches: [] };
  });

  ipcMain.handle('mcp:getToolValidationReport', async () => {
    return { success: true, report: 'Tool validation not applicable — using in-process ToolRegistry' };
  });

  ipcMain.handle('mcp:exportToolMappings', async () => {
    return { success: true, mappings: {} };
  });
}
