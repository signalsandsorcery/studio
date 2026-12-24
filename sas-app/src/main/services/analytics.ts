/**
 * Anonymous Analytics Service - GA4 Measurement Protocol
 *
 * Tracks anonymous usage metrics to understand app adoption and errors.
 * Uses a random installation ID (UUID) for unique session tracking - NOT user identification.
 * No personal information is collected or transmitted.
 *
 * PRODUCTION ONLY: Analytics are disabled in development builds.
 * Override with ENABLE_DEV_ANALYTICS=true for testing.
 */
import { app } from 'electron';
import Store from 'electron-store';
import { v4 as uuidv4 } from 'uuid';

import { IDENTITY } from '../../shared/app-identity';
import { getOrCreateFunnelId } from '../auth/funnel-id';

// GA4 Configuration.
//
// G-B2QMDKHWHF is the UNIFIED property shared with the marketing site and the
// gateway — one property so the website → install → signup funnel can be
// assembled in one place. (The app previously reported to G-PV2KV6X0Q7; that
// property stays up for history but receives nothing from this version on.)
//
// The measurement ID + Measurement Protocol api_secret are compiled in so a
// packaged build needs no env file — the api_secret only permits SENDING data,
// never reading it, so it is safe to ship. Both can be overridden at launch via
// the GA4_MEASUREMENT_ID / GA4_API_SECRET env vars (e.g. to point a dev build at
// a throwaway property). GA4 accepts POSTs with a bad/expired secret and
// silently 204s them, so a wrong secret is indistinguishable from "no data" —
// run with ANALYTICS_DEBUG=true to validate every event via /debug/mp/collect.
const GA4_MEASUREMENT_ID = process.env.GA4_MEASUREMENT_ID || 'G-B2QMDKHWHF';
const GA4_API_SECRET = process.env.GA4_API_SECRET || 'Zbe8BI-GTs-zyVllUJMZJQ';
const GA4_ENDPOINT = 'https://www.google-analytics.com/mp/collect';
const GA4_DEBUG_ENDPOINT = 'https://www.google-analytics.com/debug/mp/collect';

let warnedPlaceholderSecret = false;

// Store instance for persistent data (installation ID, first-run detection)
/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}

// Session ID - unique per app launch (not persisted)
const sessionId = Date.now().toString();
const sessionStartTime = Date.now();

// Event types we track.
//
// NAMING RULE: GA4's Measurement Protocol silently drops events whose names are
// reserved (mp/collect returns 204 either way — only /debug/mp/collect reports
// NAME_RESERVED). 'app_install' was reserved and never arrived in YEARS of
// sending. The reserved-names guard test (analytics-reserved-names.test.ts)
// enforces this list stays clean — run any new name through
// /debug/mp/collect before shipping if in doubt.
type AnalyticsEventName =
  | 'app_installed'
  | 'app_start'
  | 'app_crash'
  | 'app_session_end'
  | 'gateway_request_success'
  | 'gateway_request_fail'
  | 'setup_surge_check'
  | 'setup_presets_install'
  | 'setup_wizard_started'
  | 'setup_wizard_completed'
  | 'setup_wizard_step'
  | 'generation_started'
  | 'generation_completed'
  | 'generation_failed'
  | 'engine_start_success'
  | 'engine_start_failed'
  | 'engine_crash'
  | 'engine_restart'
  | 'engine_health_check_failed'
  | 'engine_message_thread_stall'
  | 'engine_connected'
  | 'engine_disconnected'
  | 'auth_login_started'
  | 'auth_login_success'
  | 'auth_login_failed'
  | 'auth_logout'
  | 'auth_browser_opened'
  | 'auth_callback_received'
  | 'auth_callback_failed'
  | 'auth_token_exchange_success'
  | 'auth_token_exchange_failed'
  | 'auth_me_fetch_success'
  | 'auth_me_fetch_failed'
  | 'signup_gate_shown'
  | 'signup_browser_abandoned'
  | 'deck_play'
  | 'deck_stop'
  | 'bulk_add_started'
  | 'bulk_add_completed'
  | 'bulk_add_failed'
  | 'project_bound'
  | 'project_created'
  | 'scene_created'
  | 'transition_created'
  | 'preset_install_success'
  | 'preset_install_failed'
  | 'audio_tool_install_success'
  | 'audio_tool_install_failed'
  | 'setup_surge_install'
  | 'sample_pack_install'
  | 'renderer_crash';

/**
 * Get or create a persistent installation ID.
 * This is a random UUID that persists across app launches but is NOT user-identifying.
 * It allows GA4 to track unique installations and sessions without any personal info.
 */
function getInstallationId(): string {
  let installId = getStore().get('analytics.installationId') as string | undefined;

  if (!installId) {
    installId = uuidv4();
    getStore().set('analytics.installationId', installId);
  }

  return installId;
}

/**
 * Check if analytics should be disabled
 * - Disabled in development (non-packaged) builds
 * - Can force-enable in dev with ENABLE_DEV_ANALYTICS=true
 * - Disabled in a test build
 * - Can force-disable anywhere with DISABLE_ANALYTICS=true
 */
function isDisabled(): boolean {
  // Explicit disable always wins
  if (process.env.DISABLE_ANALYTICS === 'true' || IDENTITY.test) {
    return true;
  }

  // In development, disable unless explicitly enabled
  // Guard against missing app (e.g., in test environments where electron is mocked)
  if (!app?.isPackaged) {
    return process.env.ENABLE_DEV_ANALYTICS !== 'true';
  }

  // Production: enabled by default
  return false;
}

/**
 * Verbose analytics logging. On in dev (where events only fire at all with
 * ENABLE_DEV_ANALYTICS=true) or whenever ANALYTICS_DEBUG=true is set — including
 * packaged builds, so a bad secret can be diagnosed in the field. Used to log
 * each send's HTTP status and mirror it to GA4's validation endpoint.
 */
function isDebugLoggingEnabled(): boolean {
  return process.env.ANALYTICS_DEBUG === 'true' || !app?.isPackaged;
}

/**
 * Whether a usable GA4 Measurement Protocol config is compiled in / supplied.
 * Guards against shipping the placeholder secret or an empty override. Exported
 * for a release-gate test — GA4 silently drops events when the secret is wrong,
 * so this is the only cheap way to catch a misconfiguration before shipping.
 */
export function isMeasurementProtocolConfigured(): boolean {
  return (
    GA4_MEASUREMENT_ID.startsWith('G-') &&
    GA4_API_SECRET.length > 0 &&
    !GA4_API_SECRET.startsWith('REPLACE_WITH')
  );
}

/**
 * Funnel correlation param for signup/auth-adjacent events.
 *
 * The same ID rides the gateway's signup_events rows and GA4 events (sent as
 * the X-Funnel-Id header and the funnel_id query param on /auth/electron), so
 * the app-side and server-side halves of the signup funnel join on it.
 * Minted lazily so app_install / app_start carry it from the first launch.
 */
function funnelParams(): Record<string, string> {
  if (isDisabled()) return {};
  return { funnel_id: getOrCreateFunnelId() };
}

/**
 * Send an anonymous event to GA4
 * Non-blocking, fire-and-forget - errors are silently ignored
 */
export function trackEvent(
  eventName: AnalyticsEventName,
  params?: Record<string, string | number | boolean>
): void {
  if (isDisabled()) {
    return;
  }

  if (GA4_API_SECRET.startsWith('REPLACE_WITH') && !warnedPlaceholderSecret) {
    warnedPlaceholderSecret = true;
    console.warn(
      '[Analytics] GA4_API_SECRET is still the placeholder — GA4 will silently drop every event. Mint an MP secret for G-B2QMDKHWHF.'
    );
  }

  // Calculate engagement time (how long the session has been active)
  const engagementTime = Date.now() - sessionStartTime;

  const payload = {
    client_id: getInstallationId(), // Unique per installation, not user-identifying
    events: [
      {
        name: eventName,
        params: {
          session_id: sessionId,
          engagement_time_msec: engagementTime,
          app_version: app.getVersion(),
          os_platform: process.platform,
          os_arch: process.arch,
          // debug_mode routes the event to GA4 → Admin → DebugView, the only
          // reliable way to confirm a Measurement Protocol event actually landed
          // (Realtime under-reports MP; a wrong-stream secret silently 204s).
          // DebugView events are excluded from standard reports, so this also
          // keeps dev traffic out of real metrics. Dev / ANALYTICS_DEBUG only.
          ...(isDebugLoggingEnabled() ? { debug_mode: true } : {}),
          ...params,
        },
      },
    ],
  };

  const requestBody = JSON.stringify(payload);
  const url = `${GA4_ENDPOINT}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${GA4_API_SECRET}`;

  // Fire and forget - never block the app.
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: requestBody,
  })
    .then((res) => {
      if (isDebugLoggingEnabled()) {
        console.log(`[Analytics] ${eventName} → mp/collect ${res?.status ?? '?'}`);
      }
    })
    .catch((err) => {
      // Network errors must never affect app functionality.
      if (isDebugLoggingEnabled()) {
        console.warn(`[Analytics] ${eventName} send failed:`, err);
      }
    });

  // In dev (or with ANALYTICS_DEBUG=true), mirror the event to GA4's validation
  // endpoint. mp/collect always 204s (even on a bad payload), so it tells us
  // nothing; /debug/mp/collect returns validationMessages that catch a malformed
  // payload or placeholder secret — but NOT a secret that's valid for the wrong
  // stream (that still silently drops; only DebugView proves real delivery).
  if (isDebugLoggingEnabled()) {
    const debugUrl = `${GA4_DEBUG_ENDPOINT}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${GA4_API_SECRET}`;
    fetch(debugUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: requestBody,
    })
      .then((res) => (res && typeof res.json === 'function' ? res.json() : null))
      .then((data) => {
        const messages = (data as { validationMessages?: unknown[] } | null)?.validationMessages;
        if (Array.isArray(messages) && messages.length > 0) {
          console.warn(`[Analytics] GA4 rejected "${eventName}" payload:`, messages);
        } else if (data) {
          // A clean validation only proves the PAYLOAD is well-formed — it does
          // NOT prove the api_secret is authorized for this stream (that path
          // silently 204s). Confirm real delivery in GA4 → Admin → DebugView.
          console.log(
            `[Analytics] GA4 payload for "${eventName}" is well-formed; confirm actual delivery in DebugView`
          );
        }
      })
      .catch(() => {
        // Best-effort validation only; never surface errors.
      });
  }
}

/**
 * Track app install (first launch only)
 * Uses electron-store to detect first run - this is NOT for user identification,
 * just to avoid counting the same install multiple times
 */
export function trackInstallIfFirstRun(): void {
  if (isDisabled()) {
    return;
  }

  const hasTracked = getStore().get('analytics.hasTrackedInstall', false) as boolean;

  if (!hasTracked) {
    // 'app_installed', NOT 'app_install' — the latter is a GA4-reserved name
    // that Google silently drops (discovered 2026-07-18 after it never arrived
    // across the product's entire history).
    trackEvent('app_installed', funnelParams());
    getStore().set('analytics.hasTrackedInstall', true);
  }
}

/**
 * Track app session start - called when app launches
 * This gives visibility into daily/weekly active users
 */
export function trackSessionStart(): void {
  trackEvent('app_start', funnelParams());
}

/**
 * Track app crash (uncaught exception or unhandled rejection)
 * Includes error type for categorization (no stack traces or sensitive info)
 */
export function trackCrash(errorType?: string): void {
  trackEvent('app_crash', {
    error_type: errorType || 'unknown',
  });
}

/**
 * Track gateway API request result
 */
export function trackGatewayRequest(success: boolean): void {
  trackEvent(success ? 'gateway_request_success' : 'gateway_request_fail');
}

// ===== Setup Wizard Analytics =====

/**
 * Track Surge XT detection check result.
 *
 * Deduplicated per session: the renderer polls this check repeatedly (it fired
 * 3,235 times from 9 users in one month), so only the first result and any
 * subsequent CHANGE (e.g. not-installed → installed after a mid-wizard install)
 * are sent.
 */
let lastSurgeCheckResult: boolean | null = null;

export function trackSurgeCheck(success: boolean): void {
  if (success === lastSurgeCheckResult) {
    return;
  }
  lastSurgeCheckResult = success;
  trackEvent('setup_surge_check', { success });
}

/**
 * Track presets installation result
 */
export function trackPresetsInstall(success: boolean, errorType?: string): void {
  trackEvent('setup_presets_install', {
    success,
    error_type: errorType || '',
  });
}

/**
 * Track when user starts the setup wizard
 */
export function trackWizardStarted(): void {
  trackEvent('setup_wizard_started');
}

/**
 * Track when user completes the setup wizard
 */
export function trackWizardCompleted(): void {
  trackEvent('setup_wizard_completed');
}

/**
 * Track wizard step progression
 */
export function trackWizardStep(step: string): void {
  trackEvent('setup_wizard_step', { step_name: step });
}

// ===== Generation Analytics =====

/**
 * Track when music generation starts
 */
export function trackGenerationStarted(generationType?: string): void {
  trackEvent('generation_started', {
    generation_type: generationType || 'unknown',
  });
}

/**
 * Track when music generation completes successfully
 */
export function trackGenerationCompleted(generationType?: string, durationMs?: number): void {
  trackEvent('generation_completed', {
    generation_type: generationType || 'unknown',
    duration_ms: durationMs || 0,
  });
}

/**
 * Track when music generation fails
 */
export function trackGenerationFailed(generationType?: string, errorType?: string): void {
  trackEvent('generation_failed', {
    generation_type: generationType || 'unknown',
    error_type: errorType || 'unknown',
  });
}

// ===== Engine Lifecycle Analytics =====

export function trackEngineStartSuccess(port: number, durationMs: number): void {
  trackEvent('engine_start_success', { port, duration_ms: durationMs });
}

export function trackEngineStartFailed(errorType: string): void {
  trackEvent('engine_start_failed', { error_type: errorType });
}

export function trackEngineCrash(
  exitCode: number | null,
  signal: string | null,
  pluginOp?: string | null
): void {
  trackEvent('engine_crash', {
    exit_code: exitCode ?? -1,
    signal: signal || 'unknown',
    // [Stage 0] "<op> <plugin>" breadcrumb from the engine crash log when a
    // plugin operation was in flight at crash time (PluginCrashBreadcrumb in
    // sas-audio-engine). This is the tripwire that gates the out-of-process
    // sandbox decision (the retired C++ plugin-sandbox research; git history, tag pre-scrub-2026-12-04).
    plugin_op: pluginOp || 'none',
  });
}

export function trackEngineRestart(attempt: number): void {
  trackEvent('engine_restart', { attempt });
}

export function trackEngineHealthCheckFailed(): void {
  trackEvent('engine_health_check_failed');
}

/**
 * Engine process is alive (ping answers) but its message thread has been
 * stalled past the warning threshold — typically a plugin doing heavy
 * main-thread work (e.g. Diva preset scans). `restarted` distinguishes
 * "logged and waited" from "stall exceeded the deadlock threshold".
 */
export function trackEngineMessageThreadStall(stallMs: number, restarted: boolean): void {
  trackEvent('engine_message_thread_stall', { stall_ms: stallMs, restarted });
}

export function trackEngineConnected(): void {
  trackEvent('engine_connected');
}

export function trackEngineDisconnected(): void {
  trackEvent('engine_disconnected');
}

// ===== Auth Analytics =====

export function trackAuthLoginStarted(): void {
  trackEvent('auth_login_started', funnelParams());
}

export function trackAuthLoginSuccess(): void {
  trackEvent('auth_login_success', funnelParams());
}

export function trackAuthLoginFailed(errorType: string): void {
  trackEvent('auth_login_failed', { error_type: errorType, ...funnelParams() });
}

export function trackAuthLogout(): void {
  trackEvent('auth_logout', funnelParams());
}

// ----- Granular auth-funnel events (Phase C1) --------------------------------
//
// These events break the existing coarse `auth_login_*` lifecycle into the
// individual OAuth phases so we can see WHERE drop-off happens, not just
// whether login as a whole succeeded. Each `*_failed` helper accepts an
// errorType so the GA4 reports show category counts (network / timeout /
// http_4xx / etc.) rather than just "failed".

export function trackAuthBrowserOpened(): void {
  trackEvent('auth_browser_opened', funnelParams());
}

export function trackAuthCallbackReceived(): void {
  trackEvent('auth_callback_received', funnelParams());
}

export function trackAuthCallbackFailed(errorType: string): void {
  trackEvent('auth_callback_failed', { error_type: errorType, ...funnelParams() });
}

export function trackAuthTokenExchangeSuccess(): void {
  trackEvent('auth_token_exchange_success', funnelParams());
}

export function trackAuthTokenExchangeFailed(errorType: string): void {
  trackEvent('auth_token_exchange_failed', { error_type: errorType, ...funnelParams() });
}

export function trackAuthMeFetchSuccess(): void {
  trackEvent('auth_me_fetch_success', funnelParams());
}

export function trackAuthMeFetchFailed(errorType: string): void {
  trackEvent('auth_me_fetch_failed', { error_type: errorType, ...funnelParams() });
}

// ----- Signup-funnel events --------------------------------------------------
//
// `signup_gate_shown` fires the first time the auth overlay becomes visible in
// a session — it bounds the top of the signup funnel so we can compute
// "saw gate → clicked sign in → completed OAuth" conversion.
//
// `signup_browser_abandoned` fires if the OAuth browser handoff stalls past a
// threshold (user closed the tab, got distracted, etc.). Distinct from
// `auth_callback_failed` (which means the callback arrived but failed).

export function trackSignupGateShown(variant: 'signup' | 'reauth' = 'signup'): void {
  // `variant` separates true top-of-funnel gates ('signup': brand-new user)
  // from re-auth gates ('reauth': expired session) so the funnel's first
  // stage isn't polluted by returning users.
  trackEvent('signup_gate_shown', { variant, ...funnelParams() });
}

export function trackSignupBrowserAbandoned(): void {
  trackEvent('signup_browser_abandoned', funnelParams());
}

// ===== Playback/Deck Analytics =====

export function trackDeckPlay(deckId: string): void {
  trackEvent('deck_play', { deck_id: deckId });
}

export function trackDeckStop(deckId: string): void {
  trackEvent('deck_stop', { deck_id: deckId });
}

// ===== Bulk Add Analytics =====

export function trackBulkAddStarted(trackCount: number): void {
  trackEvent('bulk_add_started', { track_count: trackCount });
}

export function trackBulkAddCompleted(trackCount: number, durationMs: number): void {
  trackEvent('bulk_add_completed', { track_count: trackCount, duration_ms: durationMs });
}

export function trackBulkAddFailed(errorType: string): void {
  trackEvent('bulk_add_failed', { error_type: errorType });
}

// ===== Project Analytics =====

/**
 * Track a project becoming bound.
 *
 * `projectKey` is used ONLY as a local dedup key (the binding service re-emits
 * 'bound' on every periodic sync — 641 events from 6 users in one month) and is
 * never transmitted. Notably the event carries NO project name: names are
 * user-authored content and stay on the user's machine.
 */
let lastProjectBoundKey: string | null = null;

export function trackProjectBound(projectKey: string): void {
  if (projectKey === lastProjectBoundKey) {
    return;
  }
  lastProjectBoundKey = projectKey;
  trackEvent('project_bound');
}

export function trackProjectCreated(): void {
  trackEvent('project_created');
}

/** Track scene creation (any source: UI, chat agent, CLI, MCP). */
export function trackSceneCreated(): void {
  trackEvent('scene_created');
}

/** Track a scene being designated as a transition between two scenes. */
export function trackTransitionCreated(): void {
  trackEvent('transition_created');
}

/** Test-only: reset the per-session dedup state (surge check, project bound). */
export function _resetSessionDedupForTests(): void {
  lastSurgeCheckResult = null;
  lastProjectBoundKey = null;
}

// ===== Installation Analytics =====

export function trackPresetInstallSuccess(): void {
  trackEvent('preset_install_success');
}

export function trackPresetInstallFailed(errorType: string): void {
  trackEvent('preset_install_failed', { error_type: errorType });
}

export function trackAudioToolInstallSuccess(): void {
  trackEvent('audio_tool_install_success');
}

export function trackAudioToolInstallFailed(errorType: string): void {
  trackEvent('audio_tool_install_failed', { error_type: errorType });
}

/**
 * Surge XT install — fires when the user starts an install (~150MB download,
 * admin password prompt). Pair with trackSurgeInstall(success, errorType) at
 * the resolve point to compute success rate per attempt.
 */
export function trackSurgeInstallStarted(): void {
  trackEvent('setup_surge_install', { status: 'started' });
}

export function trackSurgeInstall(success: boolean, errorType?: string): void {
  trackEvent('setup_surge_install', {
    status: success ? 'success' : 'failed',
    error_type: errorType || '',
  });
}

/**
 * Sample-pack install — one event for all three packs (sas-drum-pack,
 * sas-instrument-pack, sas-sample-library) keyed by `pack_id` so the
 * overall sample-pack install rate AND per-pack breakdown are both
 * sliceable in GA4.
 */
export function trackSamplePackInstallStarted(packId: string): void {
  trackEvent('sample_pack_install', { status: 'started', pack_id: packId });
}

export function trackSamplePackInstall(packId: string, success: boolean, errorType?: string): void {
  trackEvent('sample_pack_install', {
    status: success ? 'success' : 'failed',
    pack_id: packId,
    error_type: errorType || '',
  });
}

// ===== Renderer/Session Analytics =====

export function trackRendererCrash(reason: string): void {
  trackEvent('renderer_crash', { reason });
}

export function trackSessionEnd(): void {
  const sessionDurationMs = Date.now() - sessionStartTime;
  trackEvent('app_session_end', { session_duration_ms: sessionDurationMs });
}
