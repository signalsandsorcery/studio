/**
 * S-700 (dev-only, plan S-699 red team): `SAS_TRIAL_OFFLINE=1` keeps an isolated trial app off the network. Node 20's
 * fetch ignores proxy env vars, so this is in code: each guarded sender refuses before it fetches, with the typed
 * {@link TrialOfflineError} (code `TRIAL_OFFLINE`) or a refused result, and logs one line per refused call.
 *
 * Guarded senders:
 *   - the RENDERER and every other web request of every Electron session: {@link installOfflineSessionGuard} puts a
 *     `webRequest.onBeforeRequest` on the default session before any window opens, and on every session created later
 *     (`app.on('session-created')`; the app creates no partition today). It cancels every request that is not
 *     `file:`, `devtools:`, `chrome:`, `chrome-extension:`, `data:`, `blob:`, the app's own `sas-plugin:`, or http(s)
 *     to 127.0.0.1 / localhost / [::1] (the dev server), and logs one line per blocked host. This is what stops the
 *     Google Fonts loads at every boot (src/renderer/index.html:7-9, src/renderer/styles/index.css:1);
 *   - the update check (update-checker.ts `performCheck`: returns, no manifest fetch);
 *   - pack downloads (pack-download-service.ts `startDownload` answers `{success: false, error}`; the boot
 *     auto-download of `sas-patch-index-pack` in index.ts is skipped before it asks);
 *   - the gateway client (gateway-client.ts: chat completion, profile, embeddings, usage, generate-with-tools, PI);
 *   - Clerk OAuth (clerk-oauth.ts: the token exchange, the refresh, the browser sign-in);
 *   - the other gateway callers in main: the arranger upload client (gatewayJson, the blob download), the arranger
 *     sync transport (its gateway calls and blob PUTs), the Lyria texture call (audio-texture-service.ts).
 * NOT guarded in the main process (Node fetch, outside any Electron session; listed so the trial plan can record them):
 * analytics.ts, sample-pack-download-service.ts, vocal-model-installer.ts, url-text/fetch-url-text.ts,
 * plugin-protocol.ts, plugin-oauth2-service.ts, plugin-host-mixins/scoped-data.ts, and the arranger blob-uploader
 * worker (its PUTs follow a gateway call, refused first).
 *
 * Inert unless set; ignored in a packaged app (trial-dev-gate.ts). A worker thread or a plain Node process has no
 * Electron app object and counts as packaged, so the switch is OFF there (the blob-uploader worker included).
 */
import { isPackagedApp, oneSwitch } from './trial-dev-gate';

export const TRIAL_OFFLINE_ENV = 'SAS_TRIAL_OFFLINE';
export const TRIAL_OFFLINE = 'TRIAL_OFFLINE';

export class TrialOfflineError extends Error {
  readonly code = TRIAL_OFFLINE;
  constructor(readonly where: string) {
    super(`${where}: refused, the app is offline for this trial run (${TRIAL_OFFLINE_ENV}=1)`);
    this.name = 'TrialOfflineError';
  }
}

let ignoredLogged = false;

/** This process: is the trial offline switch on? An ignored value is logged once. */
export function trialOffline(): boolean {
  const r = oneSwitch(TRIAL_OFFLINE_ENV, process.env[TRIAL_OFFLINE_ENV], isPackagedApp());
  if (r.ignored && !ignoredLogged) {
    ignoredLogged = true;
    console.warn(`[TrialOffline] ${r.ignored}`);
  }
  return r.on;
}

/** At a sender: true = do not touch the network (one log line per refused call). */
export function refuseOffline(where: string): boolean {
  if (!trialOffline()) return false;
  console.warn(`[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: ${where} refused (no network in a trial run)`);
  return true;
}

/** At a sender that throws on failure: throws {@link TrialOfflineError} when offline (and logs one line). */
export function assertOnline(where: string): void {
  if (refuseOffline(where)) throw new TrialOfflineError(where);
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const LOCAL_SCHEMES = new Set(['file:', 'devtools:', 'chrome:', 'chrome-extension:', 'data:', 'blob:', 'sas-plugin:']);

/** Pure: may a web request go out while offline? `host` names what was blocked (for the one line per host). */
export function offlineRequestVerdict(url: string): { allow: boolean; host: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { allow: false, host: '(unparsable url)' };
  }
  if (LOCAL_SCHEMES.has(u.protocol)) return { allow: true, host: u.protocol };
  if ((u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') && LOCAL_HOSTS.has(u.hostname)) {
    return { allow: true, host: u.hostname };
  }
  return { allow: false, host: u.host || u.protocol };
}

/** The slice of an Electron session the guard needs (a fake in the tests). */
export interface OfflineGuardSession {
  webRequest: {
    onBeforeRequest(filter: { urls: string[] }, listener: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void): void;
  };
}

const blockedHosts = new Set<string>();

/** Cancel every non-local request of `ses` (one log line per blocked host). */
export function guardSessionOffline(ses: OfflineGuardSession): void {
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const v = offlineRequestVerdict(details.url);
    if (!v.allow && !blockedHosts.has(v.host)) {
      blockedHosts.add(v.host);
      console.warn(`[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: web request to ${v.host} cancelled (no network in a trial run)`);
    }
    callback({ cancel: !v.allow });
  });
}

/**
 * At app ready, before any window (index.ts): when offline, guard the default session and every session created
 * later. Returns whether it installed. `deps` is a test seam.
 */
export function installOfflineSessionGuard(deps?: {
  defaultSession: OfflineGuardSession;
  onSessionCreated(listener: (ses: OfflineGuardSession) => void): void;
}): boolean {
  if (!trialOffline()) return false;
  let d = deps;
  if (!d) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app, session } = require('electron') as typeof import('electron');
    d = {
      defaultSession: session.defaultSession,
      onSessionCreated: (listener): void => {
        app.on('session-created', (ses) => listener(ses));
      },
    };
  }
  guardSessionOffline(d.defaultSession);
  d.onSessionCreated((ses) => {
    if (ses !== d?.defaultSession) guardSessionOffline(ses);
  });
  console.warn(`[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: every Electron session cancels non-local web requests`);
  return true;
}

/** The boot line of the offline switch (a trial driver asserts on it). */
export const TRIAL_OFFLINE_BOOT_LINE = `[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: active (no update check, no pack download, no gateway or Clerk call)`;

/** At boot (index.ts): the offline switch's line when active, or why a set value is ignored. Returns it (tests). */
export function logTrialOfflineBootLine(): string | null {
  ignoredLogged = false;
  if (!trialOffline()) return null;
  console.warn(TRIAL_OFFLINE_BOOT_LINE);
  return TRIAL_OFFLINE_BOOT_LINE;
}

/** Tests only. */
export function _resetTrialOfflineForTests(): void {
  ignoredLogged = false;
  blockedHosts.clear();
}
