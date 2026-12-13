/**
 * Errantry-PI preflight — runs ONCE before the suite, before any spec burns
 * Gemini tokens or clutters the baseline with infra failures.
 *
 * WHY: the 2026-07-02/03 full runs failed 112-115 of 120 tests in ~1.1s each
 * with zero agent iterations — the LLM leg (gateway auth / boot state) was
 * dead the whole time. 120 opaque failures, ~10 minutes of wall clock, and a
 * poisoned latest.json, when ONE probe would have said "the agent can't
 * reach Gemini" in under ten seconds.
 *
 * Checks, in order (each with a targeted diagnosis on failure):
 *   1. GET /errantry/health      — is the bridge up at all?
 *   2. GET /errantry/smoke       — mainWindow / audioEngine / chatPlugin ready?
 *   3. POST /errantry/chat probe — does a trivial no-tool message round-trip
 *      through AgentLoop → gateway → Gemini? (~1 iteration; negligible cost)
 *
 * Skip with ERRANTRY_PI_SKIP_PREFLIGHT=1 — set automatically by the
 * `test:errantry-pi:smoke` npm script (the smoke tier is deliberately
 * LLM-free and must stay runnable when the LLM leg is down).
 */

const BRIDGE_URL = (process.env.ERRANTRY_BRIDGE_URL ?? 'http://127.0.0.1:7656').replace(/\/+$/, '');
const PROBE_MESSAGE = 'Reply with exactly the word: pong. Do not call any tools.';
const PROBE_TIMEOUT_MS = 90_000;

const BOOT_HINT =
  'Boot S&S first in another terminal:\n' +
  '  ERRANTRY_TEST=1 ERRANTRY_AUTO_CONSENT=1 ENABLE_TEST_SERVER=true npm run electron:dev';

/** Smoke checks that WARN instead of aborting — the suite still runs, but
 *  some specs will be environment-limited (see the autoConsent note below). */
const ADVISORY_CHECKS = new Set(['autoConsent']);

/** Gateway quota rejection (429). Its own diagnosis: the fix is waiting for
 *  the UTC-midnight reset (or resetting the row), NOT re-authing. */
function looksLikeQuotaExhaustion(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes('token limit exceeded') ||
    t.includes('quota') ||
    t.includes('resource exhausted') ||
    t.includes('429')
  );
}

async function fetchJson(
  url: string,
  init: RequestInit & { timeoutMs: number },
): Promise<{ status: number; body: unknown; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    // Keep the RAW text: the bridge answers errors with an HTML stack page,
    // so JSON-only capture threw away the very string that identifies the
    // failure mode (e.g. the gateway's "Token limit exceeded").
    const text = await res.text().catch(() => '');
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

function fail(step: string, detail: string): never {
  throw new Error(
    `\n[errantry-pi-preflight] ❌ ${step} failed — aborting BEFORE running the suite ` +
      `(this is one clear error instead of 120 opaque per-spec failures).\n` +
      `[errantry-pi-preflight] ${detail}\n`,
  );
}

export default async function globalSetup(): Promise<void> {
  if (process.env.ERRANTRY_PI_SKIP_PREFLIGHT === '1') {
    process.stdout.write('[errantry-pi-preflight] skipped (ERRANTRY_PI_SKIP_PREFLIGHT=1)\n');
    return;
  }

  // 1. Bridge reachable?
  try {
    const { status, body } = await fetchJson(`${BRIDGE_URL}/errantry/health`, {
      method: 'GET',
      timeoutMs: 5_000,
    });
    const ok = status === 200 && (body as { ok?: boolean } | null)?.ok === true;
    if (!ok) fail('bridge health', `GET ${BRIDGE_URL}/errantry/health → HTTP ${status}. ${BOOT_HINT}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes('[errantry-pi-preflight]')) throw err;
    fail(
      'bridge health',
      `${BRIDGE_URL} unreachable (${err instanceof Error ? err.message : String(err)}). ${BOOT_HINT}`,
    );
  }

  // 2. App subsystems ready?
  const smoke = await fetchJson(`${BRIDGE_URL}/errantry/smoke`, { method: 'GET', timeoutMs: 15_000 });
  const checks = (smoke.body as { checks?: Record<string, boolean> } | null)?.checks ?? {};
  const failedChecks = Object.entries(checks)
    .filter(([k, v]) => v !== true && !ADVISORY_CHECKS.has(k))
    .map(([k]) => k);
  if (smoke.status !== 200 || failedChecks.length > 0) {
    fail(
      'app smoke checks',
      `GET /errantry/smoke → HTTP ${smoke.status}, failing: ${failedChecks.join(', ') || '(none reported — malformed response)'}. ` +
        `mainWindow/chatPlugin failures mean the app has not finished booting; audioEngine false means the engine process is down.`,
    );
  }
  // Advisory: consent-gated specs (capability-fs-shell, approval-gate) each
  // hang for the FULL consent timeout (120s) and then fail when the app was
  // booted without ERRANTRY_AUTO_CONSENT=1 — ~10 wasted minutes per run and
  // failures that look like agent friction but are pure environment.
  if (checks.autoConsent === false) {
    process.stdout.write(
      '[errantry-pi-preflight] ⚠ ERRANTRY_AUTO_CONSENT is NOT set in the app process.\n' +
        '[errantry-pi-preflight]   Consent-gated specs (capability-fs-shell, approval-gate) will each stall\n' +
        '[errantry-pi-preflight]   ~120s on an unanswerable dialog, then fail as ENVIRONMENT failures.\n' +
        '[errantry-pi-preflight]   Re-boot with: ERRANTRY_TEST=1 ERRANTRY_AUTO_CONSENT=1 ENABLE_TEST_SERVER=true npm run electron:dev\n',
    );
  }

  // 3. Sandbox the probe. Mount a fresh blank fixture FIRST so the probe
  //    never runs inside the user's open project — before this existed, the
  //    preflight (and any pre-suite manual /errantry/chat poke) conversed in
  //    whatever project a live dev session had bound, polluting its
  //    persisted chat history and risking a stray tool call against real
  //    user data. Mount-first also captures the user's project main-side so
  //    the suite-end /errantry/restore (global-teardown.ts) can hand the
  //    session back.
  try {
    const mount = await fetchJson(`${BRIDGE_URL}/errantry/fixture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'blank' }),
      timeoutMs: 30_000,
    });
    if (mount.status !== 200) {
      fail(
        'sandbox fixture mount',
        `POST /errantry/fixture (blank) → HTTP ${mount.status}: ${JSON.stringify(mount.body).slice(0, 300)}. ` +
          `Without a sandbox project the probe would run inside the user's open project — refusing.`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('[errantry-pi-preflight]')) throw err;
    fail(
      'sandbox fixture mount',
      `POST /errantry/fixture (blank) threw: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }

  // 4. Agent leg alive? One no-tool probe through AgentLoop → gateway → Gemini.
  const startedAt = Date.now();
  let probe: { status: number; body: unknown };
  try {
    probe = await fetchJson(`${BRIDGE_URL}/errantry/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: PROBE_MESSAGE }),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (err) {
    fail(
      'agent probe',
      `POST /errantry/chat threw after ${Date.now() - startedAt}ms ` +
        `(${err instanceof Error ? err.message : String(err)}). ` +
        `The AgentLoop could not complete a trivial turn — check output.log for gateway/pi-ai errors.`,
    );
  }
  const probeBody = probe.body as { text?: string; iterations?: number } | null;
  if (probe.status !== 200) {
    // Prefer the raw response text — error pages are HTML, and the failure
    // signature (429 / "Token limit exceeded") lives in it.
    const raw = (probe.text || JSON.stringify(probe.body ?? '')).replace(/<[^>]+>/g, ' ').slice(0, 400);
    // Quota exhaustion is its OWN failure mode with its own fix. The full PI
    // suite costs more than one day of the gateway's per-user token budget,
    // so a run started on a depleted budget fails instantly from the first
    // LLM-driven spec onward (2026-07-02/03 AND 2026-07-26 incidents — both
    // read as "dead LLM leg" until the 429 was traced).
    if (looksLikeQuotaExhaustion(raw)) {
      fail(
        'agent probe — GATEWAY QUOTA EXHAUSTED',
        `The gateway rejected the probe with a token-limit error.\n` +
          `[errantry-pi-preflight]   The per-user daily budget resets at UTC midnight; until then every\n` +
          `[errantry-pi-preflight]   LLM-driven spec fails in ~1s and the run measures NOTHING.\n` +
          `[errantry-pi-preflight]   Options: wait for the reset, run a SUBSET (npx playwright test … <spec>),\n` +
          `[errantry-pi-preflight]   or drive the suite from a dedicated test account.\n` +
          `[errantry-pi-preflight]   Raw: ${raw.slice(0, 200)}`,
      );
    }
    fail(
      'agent probe',
      `POST /errantry/chat → HTTP ${probe.status} after ${Date.now() - startedAt}ms: ${raw.slice(0, 300)}. ` +
        `An instant non-200 here is almost always the gateway rejecting the LLM call — ` +
        `verify Clerk login in the app (gateway 401s surface as immediate BackendError('auth')).`,
    );
  }
  const iterations = typeof probeBody?.iterations === 'number' ? probeBody.iterations : 0;
  const text = typeof probeBody?.text === 'string' ? probeBody.text : '';
  if (iterations < 1 || text.trim().length === 0) {
    fail(
      'agent probe',
      `Probe returned iterations=${iterations}, text=${JSON.stringify(text.slice(0, 100))} — ` +
        `the loop ran but produced no usable turn. Check output.log for the underlying provider error.`,
    );
  }

  process.stdout.write(
    `[errantry-pi-preflight] ✅ bridge + app + agent leg healthy ` +
      `(probe: ${iterations} iteration${iterations === 1 ? '' : 's'}, ${Date.now() - startedAt}ms)\n`,
  );
}
