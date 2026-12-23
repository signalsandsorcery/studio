/**
 * Shared mutation-broadcast hook.
 *
 * The mutation channel (`mutations:tool-executed`) tells the renderer "an
 * agent just changed state — reload your view." Today two execution paths
 * need to fire it:
 *
 *   1. `/api/v1/execute` (CLI / external HTTP / chat-plugin subprocess)
 *   2. `host.executeAppTool` (in-process plugin call into ToolRegistry)
 *
 * Pre-fix only (1) broadcast; (2) was a latent landmine — any mutation
 * routed through it would silently fail to update the UI (C-1 / C-14 in
 * `docs/chat-cli-architecture.md`). Centralising the broadcaster here
 * means both paths reach the same renderer hook, and `main/index.ts`
 * wires it exactly once at startup.
 */

/** The one event there is. The channel's prefix is added where it is sent, so it must not be in the name here. */
export type MutationEvent = 'tool-executed';

type Broadcaster = (event: MutationEvent, data: unknown) => void;

let broadcaster: Broadcaster | null = null;

/**
 * Monotonic mutation counter, bumped before every broadcast.
 *
 * Exposed via `host.getMutationSeq()` (SDK 2.6+) so cache-keying callers
 * — e.g. the chat-plugin's `buildAmbientContext` — can detect "nothing
 * changed since last time" cheaply without subscribing to every domain
 * event. Process-local; not durable across app restarts.
 */
let mutationSeq = 0;

/**
 * Install the broadcaster. Called once from `main/index.ts` after the
 * `mainWindow` is available. Passing `null` clears it (used by tests).
 */
export function setMutationBroadcaster(fn: Broadcaster | null): void {
  broadcaster = fn;
}

interface Page { isDestroyed(): boolean; webContents: { send(channel: string, data: unknown): void } }

/** Send every mutation to the page, on the channel the preload listens to. `page` is asked each time: it may be reopened. */
export function broadcastMutationsTo(page: () => Page | null): void {
  setMutationBroadcaster((event, data) => {
    const open = page();
    if (open && !open.isDestroyed()) open.webContents.send(`mutations:${event}`, data);
  });
}

/**
 * Read the current mutation sequence number. Increments on every
 * `broadcastMutation` call (whether or not a broadcaster is wired) so
 * cache-keying logic works the same way in tests, headless mode, and
 * production.
 */
export function getMutationSeq(): number {
  return mutationSeq;
}

/**
 * Fire the broadcaster if one is wired. A no-op when null — never throws,
 * since a missing broadcaster is the normal state in tests and headless
 * environments. Bumps the mutation sequence number BEFORE invoking the
 * broadcaster so listeners that read `getMutationSeq()` synchronously
 * see the post-bump value.
 */
export function broadcastMutation(event: MutationEvent, data: unknown): void {
  mutationSeq++;
  if (broadcaster) {
    try {
      broadcaster(event, data);
    } catch (err) {
      console.warn('[mutation-broadcaster] broadcaster threw:', err);
    }
  }
}

/** Test seam — clear the broadcaster and reset the seq counter. */
export function _resetMutationBroadcasterForTests(): void {
  broadcaster = null;
  mutationSeq = 0;
}
