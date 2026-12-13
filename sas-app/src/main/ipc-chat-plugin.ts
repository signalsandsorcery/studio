/**
 * IPC bridge for the in-renderer Chat panel.
 *
 * Subprocess spawning is forbidden in the renderer, so the chat plugin's
 * AgentLoop runs in main. The renderer's `ChatPanelUI` calls
 * `window.electronAPI.chatPlugin.sendMessage(message)` over this bridge,
 * subscribes to the corresponding event channel for streaming `tool_call_*`
 * / `final_text` updates, then renders them as they arrive.
 *
 * Channel layout:
 *   `chat-plugin:send-message` (invoke) → main runs the loop, returns final
 *       `{ text, events, iterations, iterationLimitHit }`. Replies once.
 *   `chat-plugin:event` (send to renderer) → streaming AgentLoopEvent
 *       updates while the loop is running. Channel name is shared across
 *       all in-flight calls because at most one is active at a time per
 *       renderer (the input box disables itself between sends).
 *   `chat-plugin:clarification-response` (invoke) → renderer ships back
 *       the user's reply to a pending `ask_user` tool call. Resolves the
 *       Promise that the chat plugin's executor is awaiting, so the agent
 *       loop continues with the response as the tool's stdout.
 *
 * Clarification design — see also `awaitClarification` below:
 *   - Single in-flight slot. The chat plugin serializes turns via its
 *     internal `isRunning` guard, so at most one `ask_user` can be live.
 *     If the model somehow recurses, the second call rejects — its
 *     synthetic failure is fed back to the LLM so it can recover.
 *   - The Promise rejects on cancellation (`cancelPendingClarification`
 *     called when the renderer never replies before the loop unwinds).
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { PluginRegistry } from './services/plugin-registry';
import type { ChatPanelPlugin } from '@signalsandsorcery/chat-plugin';
import type {
  AgentLoopEvent,
  WorkflowProgressItem,
} from '@signalsandsorcery/chat-plugin';
import type {
  ComposeProgressEvent,
  BulkAddPlaceholderTrack,
} from '../shared/types/plugin-sdk.types';
import { onWorkflowProgress } from './services/workflow-progress-bus';
import { setInteractiveApprovalProvider } from './services/approval-gate';

const CHAT_PANEL_PLUGIN_ID = '@signalsandsorcery/chat-panel';
/**
 * Owner of the `composeProgress` listener set we tap into for the
 * `workflow_progress` bridge. The synth-generator plugin's PluginHostImpl
 * is the canonical emitter (`emitComposeProgressToPanel` in
 * `src/main/workflows/compose-scene.ts` looks it up by this same id).
 */
const SYNTH_GENERATOR_PLUGIN_ID = '@signalsandsorcery/synth-generator';
const COMPOSE_SCENE_TOOL_NAME = 'compose_scene';
const SEND_CHANNEL = 'chat-plugin:send-message';
const EVENT_CHANNEL = 'chat-plugin:event';
const CLARIFICATION_CHANNEL = 'chat-plugin:clarification-response';
const STOP_CHANNEL = 'chat-plugin:stop';
const GET_HISTORY_CHANNEL = 'chat-plugin:get-history';

function mapPlaceholderStatus(
  status: BulkAddPlaceholderTrack['status'],
): WorkflowProgressItem['status'] {
  switch (status) {
    case 'creating':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'planned':
    default:
      return 'planned';
  }
}

function getChatPlugin(): ChatPanelPlugin | null {
  const reg = PluginRegistry.getInstance().get(CHAT_PANEL_PLUGIN_ID);
  if (!reg || !reg.plugin) return null;
  // The registry stores the plugin opaquely; the chat plugin has a `chat`
  // method via its `getSkills()` surface and direct class entry. Cast is
  // safe because we registered it ourselves.
  return reg.plugin as unknown as ChatPanelPlugin;
}

interface PendingClarificationSlot {
  resolve: (response: string) => void;
  reject: (err: Error) => void;
}

let pendingClarification: PendingClarificationSlot | null = null;

/**
 * Module-level callback handed to `new ChatPanelPlugin({ awaitClarification })`
 * at registration time (see `src/plugins/index.ts`). Sets up a Promise that
 * resolves when the renderer ships back the user's reply via the
 * `chat-plugin:clarification-response` channel.
 *
 * Refuses concurrent calls — the chat plugin's loop guards against this
 * via its `isRunning` check, but rejecting here makes the contract
 * explicit so a future caller can't silently drop questions.
 */
export async function awaitClarification(
  question: string,
  // The signature must accept readonly arrays because the chat plugin
  // narrows its caller's options to `readonly string[]`. We don't use
  // `options` here directly — it travels to the renderer via the
  // `tool_call_start` event with toolName='ask_user'.
  _options?: readonly string[],
): Promise<string> {
  if (pendingClarification) {
    throw new Error(
      'A clarification request is already pending — the chat agent should not recurse.',
    );
  }
  // Reference so the unused-variable check stays happy and the parameter
  // is documented as part of the contract.
  void question;
  void _options;
  return new Promise<string>((resolve, reject) => {
    pendingClarification = { resolve, reject };
  });
}

/**
 * Reject the pending clarification (if any). Use when the panel closes,
 * the scene changes, or the loop unwinds before the renderer replies.
 * The chat plugin's executor wraps the rejection into a synthetic tool
 * failure so the model can recover instead of hanging.
 */
export function cancelPendingClarification(reason = 'Clarification cancelled'): void {
  if (!pendingClarification) return;
  const slot = pendingClarification;
  pendingClarification = null;
  slot.reject(new Error(reason));
}

/** Interpret the user's reply to an approval card. Quick-reply clicks return
 *  the option verbatim ('Approve' / 'Cancel'); typed answers get a
 *  conservative affirmative check. */
function isApprovalResponse(response: string): boolean {
  const t = response.trim().toLowerCase();
  if (t.startsWith('approve')) return true;
  return ['y', 'yes', 'ok', 'okay', 'allow', 'go ahead'].includes(t);
}

let approvalCallCounter = 0;

/** The cancel reason the send handler uses when a turn unwinds with a question still open. */
const TURN_ENDED_REASON = 'Chat turn ended before clarification was answered';

/**
 * S-645: chat turns in flight. The renderer subscribes to `chat-plugin:event`
 * only for the duration of its `chat-plugin:send-message` invoke, so the
 * approval card has a consumer only while a turn is live; outside one the
 * card would go to nobody and wait forever.
 */
let liveChatTurns = 0;

/** S-645: is the in-chat approval card's renderer listener registered right now? */
export function isChatTurnLive(): boolean {
  return liveChatTurns > 0;
}

export function registerChatPluginIpc(getMainWindow: () => BrowserWindow | null): void {
  // Interactive approval transport for the Phase 3b gate: irreversible
  // tools invoked with agent provenance surface an in-chat approval card
  // instead of an OS modal. Implemented as a SYNTHETIC ask_user exchange —
  // the renderer already knows how to render an ask_user tool_call_start
  // (question + quick-reply options) and ship the answer back on the
  // clarification channel, so this needs zero ChatPanel changes.
  // Returning null (no window / no live chat turn / another question
  // pending) tells the gate to fall back to the consent modal.
  setInteractiveApprovalProvider(async (req, signal) => {
    const window = getMainWindow();
    if (!window) return null;
    // S-645: no live turn → the renderer is not listening for the card.
    if (!isChatTurnLive()) return null;
    if (pendingClarification) return null;
    if (signal?.aborted) return null;

    approvalCallCounter += 1;
    const callId = `approval-${approvalCallCounter}`;
    let paramsSummary = '';
    try {
      const s = JSON.stringify(req.params);
      paramsSummary = s === '{}' ? '' : ` Parameters: ${s.length > 200 ? `${s.slice(0, 200)}…` : s}.`;
    } catch {
      paramsSummary = '';
    }
    const question =
      `⚠️ The agent wants to run '${req.toolName}', which cannot be undone.${paramsSummary} Approve?`;
    const toolArgs = { question, options: ['Approve', 'Cancel'] };
    const startEvent: Extract<AgentLoopEvent, { type: 'tool_call_start' }> = {
      type: 'tool_call_start',
      iteration: 0,
      callId,
      toolName: 'ask_user',
      toolArgs,
    };
    try {
      window.webContents.send(EVENT_CHANNEL, startEvent);
    } catch {
      return null;
    }

    const sendDone = (result: {
      success: boolean;
      exitCode: number;
      stdout: string;
      stderr: string;
    }): void => {
      const doneEvent: Extract<AgentLoopEvent, { type: 'tool_call_done' }> = {
        type: 'tool_call_done',
        iteration: 0,
        callId,
        toolName: 'ask_user',
        toolArgs,
        result,
      };
      try {
        window.webContents.send(EVENT_CHANNEL, doneEvent);
      } catch {
        // renderer closed — nothing to update
      }
    };

    // S-645: the window went away while the card was pending → withdraw it
    // (the gate has already answered APPROVAL_REQUIRED).
    const pendingAnswer = awaitClarification(question, ['Approve', 'Cancel']);
    const ownSlot = pendingClarification;
    const onAbort = (): void => {
      if (pendingClarification === ownSlot) {
        cancelPendingClarification('The app window closed before the approval was answered');
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await pendingAnswer;
      const approved = isApprovalResponse(response);
      sendDone({ success: true, exitCode: 0, stdout: response, stderr: '' });
      return {
        approved,
        reason: approved ? undefined : `User answered: ${response}`,
      };
    } catch (err) {
      sendDone({
        success: false,
        exitCode: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      });
      // S-645: the turn hosting the card ended (an HTTP/MCP call's card shown mid-turn): the renderer stops
      // listening, so nobody can answer it any more. That is "nobody could be asked", not a user's no.
      if (err instanceof Error && err.message === TURN_ENDED_REASON) {
        return { approved: false, required: true, reason: 'The chat turn ended before the approval was answered' };
      }
      return { approved: false, reason: 'Approval question was cancelled' };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  });

  ipcMain.handle(SEND_CHANNEL, async (_event, message: string) => {
    if (typeof message !== 'string' || message.length === 0) {
      throw new Error('chat-plugin:send-message requires a non-empty string');
    }

    const plugin = getChatPlugin();
    if (!plugin) {
      throw new Error(
        `Chat plugin '${CHAT_PANEL_PLUGIN_ID}' is not active. ` +
          `Confirm the plugin is registered and activated.`
      );
    }

    const window = getMainWindow();

    // workflow_progress bridge — surface compose_scene's per-track MIDI
    // generation progress as an inline status block in the chat panel.
    // The synth-generator plugin's host is the canonical emitter; we
    // tap its listener set for the duration of this turn and translate
    // each placeholder snapshot into a `workflow_progress` AgentLoopEvent
    // tagged with the current compose_scene tool's callId.
    //
    // Stateful callId tracking (instead of plumbing the callId through
    // `compose-scene.ts`'s emission) keeps the workflow agnostic of the
    // agent loop. The chat plugin's `AgentLoop.isRunning` guard enforces
    // serial turns, so no concurrent-turn interleaving is possible.
    //
    // TODO(v2): a single turn could call compose_scene twice serially;
    // the second call overwrites activeComposeCallId. In practice
    // compose_scene awaits internally so late progress events from the
    // first call are unlikely, but if it becomes a real issue, plumb
    // callId through compose-scene's emission.
    let activeComposeCallId: string | null = null;
    // Generic tracker for the workflow_progress bus — set on every
    // tool_call_start (any tool), cleared on the matching tool_call_done.
    // This covers tools that emit on `workflow-progress-bus` (sample-scan
    // tools, future bulk operations) without needing per-tool wiring here.
    let activeToolCallId: string | null = null;
    const synthReg = PluginRegistry.getInstance().get(SYNTH_GENERATOR_PLUGIN_ID);
    const synthHost = synthReg?.host ?? null;
    const unsubCompose = synthHost?.onComposeProgress(
      (evt: ComposeProgressEvent) => {
        if (!activeComposeCallId) return;
        // Only 'generating' carries per-track placeholders. 'planning' is
        // brief and 'complete'/'error' overlap with tool_call_done.
        if (evt.phase !== 'generating' || !evt.placeholders) return;
        const items: WorkflowProgressItem[] = evt.placeholders.map((p) => ({
          name: p.description || p.role,
          status: mapPlaceholderStatus(p.status),
          error: p.error,
        }));
        const progressEvent: Extract<
          AgentLoopEvent,
          { type: 'workflow_progress' }
        > = {
          type: 'workflow_progress',
          callId: activeComposeCallId,
          label: `Generating MIDI (${items.length} tracks)`,
          items,
        };
        try {
          window?.webContents.send(EVENT_CHANNEL, progressEvent);
        } catch {
          // Renderer may have closed mid-loop — drop the event.
        }
      },
    );

    // Generic workflow bus subscription. Any tool can call
    // `emitWorkflowProgress` from workflow-progress-bus to surface per-item
    // status without needing its own dedicated channel. Tagged with the
    // current tool's callId so the chat panel inlines the rows under the
    // right ⚡ row. Drops events if no tool is currently active (shouldn't
    // happen — tool_call_start fires before the handler runs).
    const unsubBus = onWorkflowProgress((evt) => {
      if (!activeToolCallId) return;
      const progressEvent: Extract<AgentLoopEvent, { type: 'workflow_progress' }> = {
        type: 'workflow_progress',
        callId: activeToolCallId,
        label: evt.label,
        items: evt.items,
      };
      try {
        window?.webContents.send(EVENT_CHANNEL, progressEvent);
      } catch {
        // Renderer may have closed mid-loop — drop the event.
      }
    });

    liveChatTurns += 1;
    try {
      return await plugin.chat({ message }, (event: AgentLoopEvent) => {
        if (event.type === 'tool_call_start') {
          activeToolCallId = event.callId;
          // Keep the compose-specific tracker too; the compose-progress
          // listener filters by it independently from the generic bus.
          if (event.toolName === COMPOSE_SCENE_TOOL_NAME) {
            activeComposeCallId = event.callId;
          }
        } else if (event.type === 'tool_call_done') {
          if (event.callId === activeToolCallId) activeToolCallId = null;
          if (event.callId === activeComposeCallId) activeComposeCallId = null;
        }
        try {
          window?.webContents.send(EVENT_CHANNEL, event);
        } catch {
          // Renderer may have closed mid-loop — drop the event.
        }
      });
    } finally {
      liveChatTurns -= 1;
      // Detach both listeners so they don't leak across turns or outlive
      // the renderer.
      unsubCompose?.();
      unsubBus();
      // If the loop unwound while a clarification was pending (error path,
      // cancellation), make sure the slot is cleared so the next turn
      // starts clean.
      cancelPendingClarification(TURN_ENDED_REASON);
    }
  });

  // Restart hydration — hand the renderer the conversation snapshot the
  // main-side AgentLoop restored from the ConversationStore, so the panel
  // renders the transcript the agent already remembers instead of mounting
  // blank while carrying invisible context.
  ipcMain.handle(GET_HISTORY_CHANNEL, async (): Promise<{ contents: unknown[] }> => {
    const plugin = getChatPlugin();
    if (!plugin) return { contents: [] };
    try {
      const snapshot = (
        plugin as unknown as { getHistorySnapshot?: () => unknown[] }
      ).getHistorySnapshot?.();
      return { contents: Array.isArray(snapshot) ? snapshot : [] };
    } catch {
      return { contents: [] };
    }
  });

  // Stop button — abort the in-flight AgentLoop turn. The loop stops
  // waiting (in-flight tool/LLM work detaches per the watchdog contract),
  // closes conversation history in a provider-valid shape, and replies with
  // a "Stopped" final_text through the normal event stream. Also cancels a
  // pending ask_user clarification so a stop during a question unblocks
  // immediately instead of waiting for an answer nobody will give.
  ipcMain.handle(STOP_CHANNEL, async (): Promise<{ success: boolean }> => {
    const plugin = getChatPlugin();
    if (!plugin) return { success: false };
    try {
      (plugin as unknown as { stop?: () => void }).stop?.();
    } catch {
      return { success: false };
    }
    cancelPendingClarification('Stopped by user');
    return { success: true };
  });

  ipcMain.handle(
    CLARIFICATION_CHANNEL,
    async (_event, response: string): Promise<{ success: boolean }> => {
      if (typeof response !== 'string') {
        throw new Error(
          'chat-plugin:clarification-response requires a string response',
        );
      }
      const slot = pendingClarification;
      if (!slot) {
        // Late delivery (renderer raced) — silently no-op rather than
        // throwing, so the renderer doesn't surface a confusing error
        // when the loop already moved on.
        return { success: false };
      }
      pendingClarification = null;
      slot.resolve(response);
      return { success: true };
    },
  );
}
