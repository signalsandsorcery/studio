/**
 * ArrangerPanel — the cloud Arranger embedded where the Loop B deck lived
 * (arranger-blueprint.md: the desktop embed is a plain webview of the same
 * URL the phone uses; ZERO IPC between the app and the arranger by design).
 *
 * The iframe points at the gateway-hosted SPA. Dev override: set
 * localStorage['sas.arranger.url'] = 'http://localhost:5173' and reload.
 * (The legacy loop-b PerformanceStack UI it replaced was retired 2026-09-27.)
 *
 * The header carries the SYNC cluster: freshness state from `arranger_status`
 * (DB-side recipe hashes, no rendering) and an explicit two-press Sync button
 * over `arranger_push`. Pushing renders every changed layer and holds the
 * global render lock, so it must always be user-initiated with the downtime
 * spelled out — never started implicitly (and the tool itself refuses while
 * a deck is playing). Everything rides the tools:execute bridge → the
 * ToolRegistry chokepoint; no arranger-specific IPC.
 *
 * Token handoff (single sign-in): the iframe loads with `?embed=host`, and
 * the SPA then treats THIS app as its auth authority instead of running its
 * own Clerk sign-in. Protocol: the SPA posts 'sas-arranger:token-request';
 * we answer (and proactively push on any change, ~20s cadence) with
 * 'sas-arranger:token' {token} from auth:get-token — which refreshes a
 * near-expiry id_token before returning, and yields null when signed out
 * (the SPA then shows "sign in from the app" and drops its query cache).
 * The token message is targeted at the arranger's exact origin, and inbound
 * messages are accepted only from our own iframe's contentWindow.
 *
 * After a push job completes we also post 'sas-arranger:refresh' at the
 * iframe — the SPA invalidates its query cache so the project list, bundles,
 * and freshness reflect the new push immediately instead of on its next
 * natural refetch.
 *
 * Project context: we post 'sas-arranger:project-context' {documentId, title}
 * (the bound project's cloud join key — document_id || id) in reply to every
 * token-request and whenever the bound project changes, so the embedded SPA
 * lands on and follows the app's current project instead of parking on the
 * all-projects list. Skew-safe: an older SPA simply ignores the message, and
 * we never wait on any SPA reply.
 *
 * Sync state: we post 'sas-arranger:sync-state' {phase, message} whenever
 * the push phase changes (idle / armed / running / blocked / failed) and in
 * reply to every token-request, so the SPA's freshness banner — which sits
 * two inches below our SYNC button — can say "press SYNC above" instead of
 * "push from the desktop app", and mirror the render progress while a push
 * runs. Same skew posture: an older SPA ignores it; we never wait on it.
 *
 * Cover (ArrangerCover): the iframe is never allowed to show browser-ness —
 * no white first paint, no unstyled "sign in from the app" notice, no Chrome
 * network-error page. An opaque on-brand cover sits over it until BOTH the
 * host is signed in AND the SPA has handshaken. Readiness is deliberately
 * detected from a message the CURRENTLY DEPLOYED SPA already sends (its boot
 * 'token-request'), never from a new one — the desktop app and the
 * gateway-hosted SPA version-skew freely, so the host must never depend on an
 * SPA change to reveal its own content.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

import { ArrangerCover, type ArrangerCoverVariant } from './ArrangerCover';

// The apex domain is Clerk's registered production domain (prod publishable
// keys are domain-locked to it) AND an issued cert on the gateway app — so
// the SPA, the API, and Clerk all agree on this origin.
const DEFAULT_ARRANGER_URL = 'https://signalsandsorceryapi.com/arranger/';
const URL_OVERRIDE_KEY = 'sas.arranger.url';

const SYNC_REFRESH_MS = 60_000;
const JOB_POLL_MS = 3_000;
const ARM_TIMEOUT_MS = 10_000;
const TOKEN_PUSH_MS = 20_000;
/**
 * How long the SPA gets to say anything at all before we call the frame dead.
 * Generous: a cold gateway + a slow link can take a while, and the state is
 * derived rather than latched, so a late handshake still reveals the content.
 */
const HANDSHAKE_TIMEOUT_MS = 12_000;
/** Matches the cover's `duration-300` fade — keeps it mounted until it's gone. */
const COVER_FADE_MS = 300;

export function arrangerUrl(): string {
  try {
    const override = window.localStorage.getItem(URL_OVERRIDE_KEY);
    if (override) return override;
  } catch {
    // localStorage unavailable — fall through to the default
  }
  return DEFAULT_ARRANGER_URL;
}

interface ToolEnvelope {
  success: boolean;
  result?: {
    success: boolean;
    message?: string;
    error?: string;
    changes?: Record<string, unknown>;
  };
  error?: string;
}

async function executeTool(
  name: string,
  params: Record<string, unknown>
): Promise<ToolEnvelope['result'] | null> {
  const bridge = window.electronAPI?.tools;
  if (!bridge) return null;
  const envelope = (await bridge.execute(name, params)) as ToolEnvelope;
  if (!envelope.success) return { success: false, error: envelope.error };
  return envelope.result ?? null;
}

type SyncState =
  | { kind: 'loading' }
  | { kind: 'in_sync' }
  | { kind: 'stale'; changed: number; added: number; removed: number }
  | { kind: 'never_pushed' }
  | { kind: 'unavailable'; detail: string };

type PushPhase =
  | { kind: 'idle' }
  | { kind: 'armed' }
  | { kind: 'running'; jobId: string; progressMessage: string }
  | { kind: 'blocked'; detail: string }
  | { kind: 'failed'; detail: string };

function staleCount(state: SyncState): number {
  return state.kind === 'stale' ? state.changed + state.added + state.removed : 0;
}

interface SyncStateMessage {
  type: 'sas-arranger:sync-state';
  phase: PushPhase['kind'];
  message: string | null;
}

/** The SPA-facing view of a push phase: the phase name plus our own status text. */
export function syncStateMessage(push: PushPhase): SyncStateMessage {
  const message =
    push.kind === 'running'
      ? push.progressMessage
      : push.kind === 'blocked' || push.kind === 'failed'
        ? push.detail
        : null;
  return { type: 'sas-arranger:sync-state', phase: push.kind, message };
}

interface ArrangerPanelProps {
  /**
   * Whether the app currently holds a Clerk profile. Used ONLY as a change
   * trigger to re-read the token immediately (instead of waiting out the 20s
   * poll) — never as the cover's truth: on an offline launch the profile fetch
   * fails as 'unreachable' and clerkUser stays null while a perfectly good
   * token is still in storage. `auth:get-token` is the single source of truth.
   */
  hostSignedIn: boolean;
  /** True while the browser OAuth handoff is outstanding. */
  isAuthenticating: boolean;
  /** Start the app's Clerk sign-in (same action the app-level gate dispatches). */
  onSignIn: () => void;
  /** The bound project's cloud join key (document_id || id); null when unbound. */
  boundDocumentId: string | null;
  /** The bound project's display name, forwarded as the cloud row's title. */
  boundProjectTitle: string | null;
}

export function ArrangerPanel({
  hostSignedIn,
  isAuthenticating,
  onSignIn,
  boundDocumentId,
  boundProjectTitle,
}: ArrangerPanelProps): JSX.Element {
  const url = useMemo(() => arrangerUrl(), []);
  const embedUrl = useMemo(() => {
    try {
      const u = new URL(url);
      u.searchParams.set('embed', 'host');
      return u.toString();
    } catch {
      return url;
    }
  }, [url]);
  const arrangerOrigin = useMemo(() => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }, [url]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastSentToken = useRef<string | null | undefined>(undefined);
  const lastSentContext = useRef<string | undefined>(undefined);
  const lastSentSync = useRef<string | undefined>(undefined);
  /** JSON of the last SyncState applied — dedupes the SPA refresh nudge. */
  const lastAppliedSync = useRef<string | undefined>(undefined);
  /** Host session as the TOKEN reports it — the cover's only auth truth. */
  const [hostAuth, setHostAuth] = useState<'unknown' | 'signed_in' | 'signed_out'>('unknown');
  /** True once the SPA has said anything at all — proof the frame really booted. */
  const [handshakeSeen, setHandshakeSeen] = useState(false);
  const [watchdogExpired, setWatchdogExpired] = useState(false);
  /** Bumped by Retry; keys the iframe so it remounts and re-navigates. */
  const [reloadNonce, setReloadNonce] = useState(0);
  const [sync, setSync] = useState<SyncState>({ kind: 'loading' });
  /** The mix currently selected in the embedded SPA (bridge-pushed). */
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null);
  const [exportState, setExportState] = useState<
    | { kind: 'idle' }
    | { kind: 'running'; jobId: string; detail: string }
    | { kind: 'done'; detail: string }
    | { kind: 'failed'; detail: string }
  >({ kind: 'idle' });
  /** Seam → composer handoff (SPA ✎ action): create_transition_scene state. */
  const [transitionState, setTransitionState] = useState<
    | { kind: 'idle' }
    | { kind: 'running'; detail: string }
    | { kind: 'done'; detail: string }
    | { kind: 'failed'; detail: string }
  >({ kind: 'idle' });
  const [push, setPush] = useState<PushPhase>({ kind: 'idle' });
  const pushRef = useRef(push);
  pushRef.current = push;
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The embedded SPA's freshness banner is the gateway project detail it
  // fetched on mount — it never re-polls. Only THIS poll watches freshness
  // over time, so every change it observes (stale ↔ in_sync, counts moving)
  // nudges the SPA to refetch via the existing 'sas-arranger:refresh'
  // channel. Without it the header badge and the banner two inches below it
  // drift apart ("cloud in sync" above "2 layer(s) changed", yapyap
  // 2026-08-29). Deduped on value; 'loading' and bridge blips ('unavailable')
  // carry nothing new for the SPA to fetch.
  const applySync = useCallback(
    (next: SyncState): void => {
      setSync(next);
      const key = JSON.stringify(next);
      if (key === lastAppliedSync.current) return;
      lastAppliedSync.current = key;
      if (next.kind === 'loading' || next.kind === 'unavailable') return;
      if (!arrangerOrigin) return;
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'sas-arranger:refresh' },
        arrangerOrigin
      );
    },
    [arrangerOrigin]
  );

  const refreshSync = useCallback(async (): Promise<void> => {
    if (pushRef.current.kind === 'running') return;
    const result = await executeTool('arranger_status', {});
    if (!result) {
      applySync({ kind: 'unavailable', detail: 'bridge unavailable' });
      return;
    }
    if (result.success) {
      const changes = result.changes ?? {};
      const state = String(changes.state ?? 'unknown');
      if (state === 'in_sync') {
        applySync({ kind: 'in_sync' });
      } else if (state === 'stale') {
        const count = (key: string): number => {
          const v = changes[key];
          return Array.isArray(v) ? v.length : 0;
        };
        applySync({
          kind: 'stale',
          changed: count('changedLayers'),
          added: count('addedLayers'),
          removed: count('removedLayers'),
        });
      } else if (state === 'never_pushed') {
        // The cloud row exists (the embed creates it so it can follow the
        // bound project) but no bundle has ever been sealed — the gateway
        // says so in a SUCCESS envelope. Same user-facing state as the
        // no-row error below: SYNC must be enabled, not greyed out.
        applySync({ kind: 'never_pushed' });
      } else {
        applySync({ kind: 'unavailable', detail: state });
      }
    } else if (result.error === 'never_pushed') {
      applySync({ kind: 'never_pushed' });
    } else {
      applySync({ kind: 'unavailable', detail: result.message ?? result.error ?? 'unknown' });
    }
  }, [applySync]);

  useEffect(() => {
    void refreshSync();
    const interval = setInterval(() => void refreshSync(), SYNC_REFRESH_MS);
    return () => clearInterval(interval);
  }, [refreshSync]);

  useEffect(() => {
    return () => {
      if (armTimer.current) clearTimeout(armTimer.current);
    };
  }, []);

  // Auth handoff: answer the SPA's token requests and push whenever the
  // host session changes (refresh, sign-in, sign-out). auth:get-token
  // refreshes near-expiry tokens itself, so what we forward is never about
  // to lapse; null means signed out and is forwarded as such.
  const sendToken = useCallback(
    async (force: boolean): Promise<void> => {
      let token: string | null = null;
      try {
        const res = await window.electronAPI?.auth?.getToken();
        token = res?.token ?? null;
      } catch {
        token = null;
      }
      // Read auth BEFORE the delivery guards: the cover must know we're signed
      // out even when there is nowhere to post (malformed dev-override URL, or
      // the frame not yet mounted).
      setHostAuth(token ? 'signed_in' : 'signed_out');
      if (!arrangerOrigin) return;
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      if (!force && token === lastSentToken.current) return;
      lastSentToken.current = token;
      target.postMessage({ type: 'sas-arranger:token', token }, arrangerOrigin);
    },
    [arrangerOrigin]
  );

  // Bound-project handoff: tell the SPA which project the app is on so the
  // embed follows it (and creates its cloud entry when never pushed). Posted
  // forced on every token-request (the guaranteed delivery path — a frame
  // that has not booted loses earlier posts) and deduped on value change.
  // Only ever posted while a project is bound; unbinding sends nothing.
  const sendProjectContext = useCallback(
    (force: boolean): void => {
      if (!arrangerOrigin || !boundDocumentId) return;
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      const key = `${boundDocumentId}\u0000${boundProjectTitle ?? ''}`;
      if (!force && key === lastSentContext.current) return;
      lastSentContext.current = key;
      target.postMessage(
        {
          type: 'sas-arranger:project-context',
          documentId: boundDocumentId,
          title: boundProjectTitle,
        },
        arrangerOrigin
      );
    },
    [arrangerOrigin, boundDocumentId, boundProjectTitle]
  );

  // Bound project changed (or first became known): push the new context.
  // An early post into a not-yet-booted frame is lossy but harmless — the
  // token-request reply above is the delivery that always lands.
  useEffect(() => {
    sendProjectContext(false);
  }, [sendProjectContext]);

  // Sync-phase handoff: keep the SPA's freshness banner in the same voice as
  // the SYNC button above it. Forced on every token-request (delivery that
  // always lands), deduped on value change otherwise. Reads the ref so the
  // forced path sees the CURRENT phase, not the closure's.
  const sendSyncState = useCallback(
    (force: boolean): void => {
      if (!arrangerOrigin) return;
      const target = iframeRef.current?.contentWindow;
      if (!target) return;
      const payload = syncStateMessage(pushRef.current);
      const key = `${payload.phase}\u0000${payload.message ?? ''}`;
      if (!force && key === lastSentSync.current) return;
      lastSentSync.current = key;
      target.postMessage(payload, arrangerOrigin);
    },
    [arrangerOrigin]
  );

  useEffect(() => {
    sendSyncState(false);
  }, [push, sendSyncState]);

  // Seam ✎ in the embedded SPA: create the transition scene bridging the
  // seam's two source scenes in the composer. The tool authors it in the
  // TARGET scene's key and makes it the active scene, so it appears in
  // LOOP-A immediately (tools:execute broadcasts the mutation).
  const composeTransition = useCallback(
    async (fromSceneId: string, toSceneId: string, seamLabel: string): Promise<void> => {
      setTransitionState({ kind: 'running', detail: `Composing the ${seamLabel} transition…` });
      const result = await executeTool('create_transition_scene', {
        fromScene: fromSceneId,
        toScene: toSceneId,
      });
      if (result?.success) {
        const name = (result.changes as { name?: string } | undefined)?.name ?? 'transition';
        setTransitionState({
          kind: 'done',
          detail: `⇄ "${name}" created — it is now the active scene in the composer`,
        });
      } else {
        const suggestion = (result as { suggestion?: string } | null)?.suggestion;
        setTransitionState({
          kind: 'failed',
          detail: `${result?.error ?? result?.message ?? 'transition creation failed'}${
            suggestion ? ` — ${suggestion}` : ''
          }`,
        });
      }
    },
    []
  );

  // Transition status is transient — clear it so it stops masking the
  // freshness/sync line once the user has had a chance to read it.
  useEffect(() => {
    if (transitionState.kind !== 'done' && transitionState.kind !== 'failed') return;
    const timer = setTimeout(() => setTransitionState({ kind: 'idle' }), 10_000);
    return () => clearTimeout(timer);
  }, [transitionState]);

  useEffect(() => {
    if (!arrangerOrigin) return;
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== arrangerOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      // ANY message from our own frame proves the SPA booted and its JS ran.
      // Deliberately not keyed to a specific message type — every deployed
      // embed build posts 'token-request' at boot, so the cover lifts without
      // the SPA needing to learn a new one.
      setHandshakeSeen(true);
      const data = event.data as {
        type?: unknown;
        draftId?: unknown;
        fromSceneId?: unknown;
        toSceneId?: unknown;
        seamLabel?: unknown;
      } | null;
      if (data?.type === 'sas-arranger:token-request') {
        void sendToken(true);
        sendProjectContext(true);
        sendSyncState(true);
      }
      if (data?.type === 'sas-arranger:draft-selected') {
        setSelectedDraftId(typeof data.draftId === 'string' ? data.draftId : null);
      }
      if (
        data?.type === 'sas-arranger:compose-transition' &&
        typeof data.fromSceneId === 'string' &&
        typeof data.toSceneId === 'string'
      ) {
        void composeTransition(
          data.fromSceneId,
          data.toSceneId,
          typeof data.seamLabel === 'string' ? data.seamLabel : 'seam'
        );
      }
    };
    window.addEventListener('message', onMessage);
    // Read auth once immediately — otherwise the cover would sit on
    // 'connecting' for a whole poll interval on every mount.
    void sendToken(true);
    const interval = setInterval(() => void sendToken(false), TOKEN_PUSH_MS);
    return () => {
      window.removeEventListener('message', onMessage);
      clearInterval(interval);
    };
  }, [arrangerOrigin, sendToken, sendProjectContext, sendSyncState, composeTransition]);

  // Host session changed (sign-in, sign-out, account switch): re-read the token
  // NOW rather than leaving the SPA on stale auth for up to a poll interval.
  // The first render already reads it via the effect above, so skip that pass.
  const sawFirstAuthProp = useRef(false);
  useEffect(() => {
    if (!sawFirstAuthProp.current) {
      sawFirstAuthProp.current = true;
      return;
    }
    void sendToken(true);
  }, [hostSignedIn, sendToken]);

  // The gateway rejected our token and the refresh grant couldn't save it.
  // Same broadcast the app-level re-auth gate listens to — re-read so the
  // cover flips to signed_out on the same event rather than a poll later.
  useEffect(() => {
    const gateway = window.electronAPI?.gateway;
    if (!gateway?.onAuthExpired) return;
    return gateway.onAuthExpired(() => void sendToken(true));
  }, [sendToken]);

  // Handshake watchdog. Restarts on Retry; the expiry is a signal, not a
  // verdict — `coverVariant` re-derives every render, so a handshake that
  // arrives late still reveals the arranger.
  useEffect(() => {
    setWatchdogExpired(false);
    const timer = setTimeout(() => setWatchdogExpired(true), HANDSHAKE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [reloadNonce]);

  const onRetry = useCallback((): void => {
    setHandshakeSeen(false);
    // Force the next push to actually post — the remounted frame has no token.
    lastSentToken.current = undefined;
    lastSentContext.current = undefined;
    lastSentSync.current = undefined;
    setReloadNonce((n) => n + 1);
  }, []);

  // Tell the embedded SPA to drop its query cache — a fresh push changes the
  // project list, freshness, and bundle set it is showing. Non-sensitive, but
  // still targeted at the arranger's exact origin.
  const notifySpaRefresh = useCallback((): void => {
    if (!arrangerOrigin) return;
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'sas-arranger:refresh' },
      arrangerOrigin
    );
  }, [arrangerOrigin]);

  // Poll the async push job until it lands, then re-check freshness.
  useEffect(() => {
    if (push.kind !== 'running') return;
    const { jobId } = push;
    const interval = setInterval(() => {
      void (async () => {
        const result = await executeTool('get_job_status', { jobId });
        const changes = result?.changes ?? {};
        const status = String(changes.status ?? '');
        if (status === 'completed') {
          setPush({ kind: 'idle' });
          void refreshSync();
          notifySpaRefresh();
        } else if (status === 'failed' || (result && !result.success)) {
          setPush({
            kind: 'failed',
            detail: String(changes.progressMessage ?? result?.message ?? 'push failed'),
          });
        } else if (status === 'running' || status === 'queued') {
          setPush({
            kind: 'running',
            jobId,
            progressMessage: String(changes.progressMessage ?? 'rendering…'),
          });
        }
      })();
    }, JOB_POLL_MS);
    return () => clearInterval(interval);
  }, [push, refreshSync, notifySpaRefresh]);

  const startPush = useCallback(async (): Promise<void> => {
    setPush({ kind: 'running', jobId: '', progressMessage: 'starting…' });
    const result = await executeTool('arranger_push', {});
    if (result?.success) {
      const jobId = String(result.changes?.jobId ?? '');
      setPush({ kind: 'running', jobId, progressMessage: 'rendering…' });
    } else if (result?.error === 'playback_active') {
      setPush({ kind: 'blocked', detail: 'Stop playback first — pushing locks the decks.' });
    } else {
      setPush({ kind: 'failed', detail: result?.message ?? result?.error ?? 'push failed' });
    }
  }, []);

  // Export Mix to Ableton: run the registered tool against the mix currently
  // selected in the embedded SPA; the bundle lands in the Live extension's
  // handoff dir (no engine, no render lock — safe during playback).
  const startExport = useCallback(async (): Promise<void> => {
    if (!selectedDraftId) return;
    setExportState({ kind: 'running', jobId: '', detail: 'starting…' });
    const result = await executeTool('arranger_export_ableton', { draftId: selectedDraftId });
    if (result?.success) {
      const jobId = String(result.changes?.jobId ?? '');
      setExportState({ kind: 'running', jobId, detail: 'exporting…' });
    } else {
      setExportState({
        kind: 'failed',
        detail: result?.message ?? result?.error ?? 'export failed',
      });
    }
  }, [selectedDraftId]);

  useEffect(() => {
    if (exportState.kind !== 'running' || !exportState.jobId) return;
    const { jobId } = exportState;
    const interval = setInterval(() => {
      void (async () => {
        const result = await executeTool('get_job_status', { jobId });
        const changes = result?.changes ?? {};
        const status = String(changes.status ?? '');
        if (status === 'completed') {
          setExportState({ kind: 'done', detail: 'exported — in Live: "Import S&S mix"' });
        } else if (status === 'failed' || (result && !result.success)) {
          setExportState({
            kind: 'failed',
            detail: String(changes.progressMessage ?? result?.message ?? 'export failed'),
          });
        } else {
          setExportState({
            kind: 'running',
            jobId,
            detail: String(changes.progressMessage ?? 'exporting…'),
          });
        }
      })();
    }, JOB_POLL_MS);
    return () => clearInterval(interval);
  }, [exportState]);

  const onSyncClick = useCallback((): void => {
    if (push.kind === 'armed') {
      if (armTimer.current) clearTimeout(armTimer.current);
      void startPush();
      return;
    }
    setPush({ kind: 'armed' });
    if (armTimer.current) clearTimeout(armTimer.current);
    armTimer.current = setTimeout(() => {
      if (pushRef.current.kind === 'armed') setPush({ kind: 'idle' });
    }, ARM_TIMEOUT_MS);
  }, [push.kind, startPush]);

  // Which cover, if any. Derived every render rather than latched, so any one
  // input recovering — a late handshake, a fresh sign-in, a successful Retry —
  // clears it without needing its own transition.
  const coverVariant: ArrangerCoverVariant | null =
    hostAuth === 'signed_out'
      ? 'signed_out'
      : handshakeSeen && hostAuth === 'signed_in'
        ? null
        : watchdogExpired
          ? 'unreachable'
          : 'connecting';

  // Keep the cover mounted through its fade-out so the arranger doesn't pop in.
  // Starts non-null: the very first paint is covered, never a white frame.
  const [visibleCover, setVisibleCover] = useState<ArrangerCoverVariant | null>('connecting');
  useEffect(() => {
    if (coverVariant) {
      setVisibleCover(coverVariant);
      return;
    }
    const timer = setTimeout(() => setVisibleCover(null), COVER_FADE_MS);
    return () => clearTimeout(timer);
  }, [coverVariant]);

  const syncEnabled =
    (sync.kind === 'stale' || sync.kind === 'never_pushed') &&
    (push.kind === 'idle' || push.kind === 'armed' || push.kind === 'blocked' || push.kind === 'failed');

  const statusText = ((): string => {
    if (transitionState.kind !== 'idle') return transitionState.detail;
    if (exportState.kind === 'running') return exportState.detail;
    if (exportState.kind === 'done') return exportState.detail;
    if (exportState.kind === 'failed') return exportState.detail;
    if (push.kind === 'running') return push.progressMessage;
    if (push.kind === 'armed')
      return sync.kind === 'never_pushed'
        ? 'First sync renders EVERY layer (minutes; playback locked) — press SYNC again'
        : `Renders ${staleCount(sync)} changed layer(s); playback locked while it runs — press SYNC again`;
    if (push.kind === 'blocked') return push.detail;
    if (push.kind === 'failed') return push.detail;
    switch (sync.kind) {
      case 'loading':
        return 'checking cloud sync…';
      case 'in_sync':
        return 'cloud in sync';
      case 'stale':
        return `${staleCount(sync)} layer(s) out of sync`;
      case 'never_pushed':
        return 'not on the cloud yet';
      case 'unavailable':
        return sync.detail;
    }
  })();

  return (
    <div className="flex flex-col h-full bg-sas-bg">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-sas-border text-xs text-sas-muted">
        <span className="flex items-center gap-2 min-w-0">
          <span className="font-semibold tracking-wide shrink-0">ARRANGER</span>
          <span
            className={`truncate ${
              push.kind === 'blocked' ||
              push.kind === 'failed' ||
              exportState.kind === 'failed' ||
              transitionState.kind === 'failed'
                ? 'text-red-400'
                : sync.kind === 'stale' || sync.kind === 'never_pushed'
                  ? 'text-amber-400'
                  : ''
            }`}
            title={statusText}
          >
            {statusText}
          </span>
        </span>
        <span className="flex items-center gap-3 shrink-0">
          <button
            className={`px-2 py-0.5 rounded border inline-flex items-center gap-1.5 ${
              syncEnabled
                ? push.kind === 'armed'
                  ? 'border-amber-400 text-amber-300'
                  : 'border-sas-border hover:text-sas-text'
                : push.kind === 'running'
                  ? 'border-amber-400/50 text-amber-300/80 cursor-progress'
                  : 'border-transparent opacity-40 cursor-default'
            }`}
            disabled={!syncEnabled}
            aria-busy={push.kind === 'running'}
            onClick={onSyncClick}
            title={
              push.kind === 'running'
                ? `Syncing — ${push.progressMessage}`
                : 'Freeze & push changed layers to the cloud arranger (renders audio; playback locks while it runs)'
            }
          >
            {push.kind === 'running' && (
              <Loader2 className="w-3 h-3 animate-spin" data-testid="sync-spinner" />
            )}
            {push.kind === 'running' ? 'SYNCING…' : push.kind === 'armed' ? 'CONFIRM SYNC' : 'SYNC'}
          </button>
          <button
            className={`px-2 py-0.5 rounded border ${
              selectedDraftId && exportState.kind !== 'running'
                ? 'border-sas-border hover:text-sas-text'
                : 'border-transparent opacity-40 cursor-default'
            }`}
            disabled={!selectedDraftId || exportState.kind === 'running'}
            onClick={() => void startExport()}
            title="Export the selected mix as an Ableton arrangement bundle (stems + clip placement + reference master)"
          >
            {exportState.kind === 'running' ? 'EXPORTING…' : '→ ABLETON'}
          </button>
          <button
            className="hover:text-sas-text underline-offset-2 hover:underline"
            onClick={() => window.open(url, '_blank')}
            title="Open the arranger in your browser"
          >
            open in browser
          </button>
        </span>
      </div>
      <div className="relative flex-1 min-h-0">
        <iframe
          key={reloadNonce}
          ref={iframeRef}
          src={embedUrl}
          title="S&S Arranger"
          className="absolute inset-0 w-full h-full border-0"
          allow="autoplay; encrypted-media; clipboard-write"
        />
        {visibleCover && (
          <div
            className={`absolute inset-0 transition-opacity duration-300 ${
              coverVariant ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            <ArrangerCover
              variant={visibleCover}
              url={url}
              onSignIn={onSignIn}
              isAuthenticating={isAuthenticating}
              onRetry={onRetry}
            />
          </div>
        )}
      </div>
    </div>
  );
}
