/**
 * Project transition guard — ONE project open / create / bind at a time.
 *
 * Opening, creating, or binding a project is a multi-second, stop-the-world
 * sequence (transport stop → outgoing-project save → engine projectLoad /
 * projectNew → deck assignment → binding-state flip). Two of them interleaving
 * — a second row click on the project selector while the first open is still
 * loading, ⌘O during a switch, an agent `project_switch` racing the UI — leaves
 * the engine, the DB binding, and the renderer disagreeing about which project
 * is live (2026-08-30: a second open from the start screen overwrote the first
 * mid-load; it happened to land, but only by luck of ordering).
 *
 * The renderer disables its own controls while a transition is in flight; this
 * module is the defense in depth behind every entry point (IPC handlers AND
 * agent tools), so no caller can start a transition while another is running.
 * A rejected caller gets a structured `busy` result — it never queues, because
 * the second request was almost always a mistaken repeat of the first.
 *
 * Process-wide singleton state, main process only. Not persisted.
 */

/**
 * S-483 (red team S7): 'save-as' is a core project's Save As, which moves the open document to the copy. S-704:
 * 'close' is `project_close` closing a core project (headless, D-499).
 */
export type ProjectTransitionKind = 'open' | 'open-file' | 'new' | 'bind' | 'save-as' | 'close';

export interface ProjectTransitionInfo {
  kind: ProjectTransitionKind;
  /** Free-text detail for logs and the busy message (project id, path, name). */
  label: string;
  /** `Date.now()` when the transition began. */
  startedAt: number;
}

/** Structured refusal returned to a caller that tried to start a second transition. */
export interface ProjectTransitionBusyResult {
  success: false;
  busy: true;
  /** Stable machine-readable code (mirrors `TRANSITION_RENDER_IN_PROGRESS`). */
  code: 'PROJECT_TRANSITION_IN_PROGRESS';
  /** Human-readable explanation, safe to surface directly in the UI. */
  error: string;
  /** The transition that is still running. */
  inProgress: ProjectTransitionInfo;
}

/**
 * S-242 (10-04): a project WRITE that arrives while a transition is in flight waits for it (bounded), then runs
 * against the project the transition left bound — or is refused with this envelope. Without the wait a write in the
 * window landed in whichever project the binding named at that instant (the outgoing one, for 20–90 s of a
 * mid-session open). Reads never wait.
 */
export interface ProjectStillLoadingResult {
  success: false;
  busy: true;
  code: 'PROJECT_STILL_LOADING';
  error: string;
  inProgress: ProjectTransitionInfo;
}

/** How long a write waits for an in-flight transition before it is refused. */
export const PROJECT_WRITE_WAIT_MS = 120_000;

/**
 * Tools that START a transition: `runExclusiveProjectTransition` refuses them with the busy envelope (they never
 * queue), so the write gate leaves them alone.
 */
export const TRANSITION_STARTER_TOOLS: ReadonlySet<string> = new Set(['project_switch', 'project_open', 'project_close']);

/** Whether `ToolRegistry.execute` holds this tool back while a transition is in flight. */
export function shouldGateToolDuringTransition(name: string, readOnly: boolean): boolean {
  return !readOnly && !TRANSITION_STARTER_TOOLS.has(name);
}

let current: ProjectTransitionInfo | null = null;
const idleWaiters = new Set<() => void>();

function releaseIdleWaiters(): void {
  for (const wake of [...idleWaiters]) wake();
  idleWaiters.clear();
}

function describeKind(kind: ProjectTransitionKind): string {
  switch (kind) {
    case 'open':
      return 'still opening';
    case 'open-file':
      return 'still opening from disk';
    case 'new':
      return 'still being created';
    case 'bind':
      return 'still being bound';
    case 'save-as':
      return 'still being copied (Save As)';
    case 'close':
      return 'still closing';
  }
}

/** The transition currently in flight, or null when idle. */
export function getProjectTransitionInProgress(): ProjectTransitionInfo | null {
  return current;
}

export function isProjectTransitionInProgress(): boolean {
  return current !== null;
}

/** Build the refusal envelope for a caller blocked by `inProgress`. */
export function buildProjectTransitionBusyResult(
  inProgress: ProjectTransitionInfo
): ProjectTransitionBusyResult {
  return {
    success: false,
    busy: true,
    code: 'PROJECT_TRANSITION_IN_PROGRESS',
    error: `A project is ${describeKind(inProgress.kind)} — wait for it to finish (or fail) before opening or creating another`,
    inProgress,
  };
}

export function buildProjectStillLoadingResult(inProgress: ProjectTransitionInfo): ProjectStillLoadingResult {
  return {
    success: false,
    busy: true,
    code: 'PROJECT_STILL_LOADING',
    error: `The project is still loading (${describeKind(inProgress.kind)} for more than ${Math.round(PROJECT_WRITE_WAIT_MS / 1000)} s) — try again when it has finished`,
    inProgress,
  };
}

/** Resolves 'idle' at once when no transition runs, else when it ends — or 'timeout' after `boundMs`. */
export function waitForProjectTransitionIdle(boundMs: number): Promise<'idle' | 'timeout'> {
  if (!current) return Promise.resolve('idle');
  return new Promise((resolve: (outcome: 'idle' | 'timeout') => void) => {
    const wake = (): void => {
      clearTimeout(timer);
      resolve('idle');
    };
    const timer = setTimeout(() => {
      idleWaiters.delete(wake);
      resolve('timeout');
    }, boundMs);
    idleWaiters.add(wake);
  });
}

/**
 * The write gate: `null` = go ahead (no transition, or the one in flight has finished); otherwise the
 * still-loading envelope after `boundMs`. A transition that starts right as the previous one ends is waited out
 * too (one shared budget), so the write never runs inside a half-switched state.
 */
export async function gateProjectWrite(
  what: string,
  boundMs: number = PROJECT_WRITE_WAIT_MS
): Promise<ProjectStillLoadingResult | null> {
  if (!current) return null;
  const startedAt = Date.now();
  const first = current;
  console.log(`[ProjectTransitionGuard] ${what} waits — a project is ${describeKind(first.kind)} (${first.label})`);
  while (current) {
    const blocking: ProjectTransitionInfo = current;
    const left = boundMs - (Date.now() - startedAt);
    if (left <= 0 || (await waitForProjectTransitionIdle(left)) === 'timeout') {
      console.warn(
        `[ProjectTransitionGuard] ${what} REFUSED — the project is still loading after ${boundMs} ms (${blocking.kind}: ${blocking.label})`
      );
      return buildProjectStillLoadingResult(current ?? blocking);
    }
  }
  console.log(`[ProjectTransitionGuard] ${what} proceeds after waiting ${Date.now() - startedAt} ms (the ${first.kind} finished)`);
  return null;
}

/** Type guard for callers that get `T | ProjectTransitionBusyResult` back. */
export function isProjectTransitionBusyResult(value: unknown): value is ProjectTransitionBusyResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { busy?: unknown }).busy === true &&
    (value as { code?: unknown }).code === 'PROJECT_TRANSITION_IN_PROGRESS'
  );
}

/**
 * Run `fn` as the one-and-only project transition. If another transition is
 * already in flight, `fn` is NOT called and the busy envelope is returned
 * instead. The slot is released when `fn` settles — resolve or throw — so a
 * failed open never wedges the app in a permanently "busy" state.
 */
export async function runExclusiveProjectTransition<T>(
  kind: ProjectTransitionKind,
  label: string,
  fn: () => Promise<T>
): Promise<T | ProjectTransitionBusyResult> {
  if (current) {
    console.warn(
      `[ProjectTransitionGuard] Refusing ${kind} (${label}) — ${current.kind} (${current.label}) in flight for ${Date.now() - current.startedAt}ms`
    );
    return buildProjectTransitionBusyResult(current);
  }
  const info: ProjectTransitionInfo = { kind, label, startedAt: Date.now() };
  current = info;
  try {
    return await fn();
  } finally {
    // Only release our own slot — never a successor's (defensive; with the
    // busy short-circuit above there is no legitimate way for it to differ).
    if (current === info) {
      current = null;
      releaseIdleWaiters();
    }
  }
}

/** Test-only: forget any in-flight transition. */
export function __resetProjectTransitionGuardForTesting(): void {
  current = null;
  releaseIdleWaiters();
}
