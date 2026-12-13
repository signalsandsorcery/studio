/**
 * Errantry-PI suite-level teardown — hand the live session back to the user.
 *
 * Every fixture mount rebinds the running app to a throwaway
 * `errantry-blank-*` project, and per-test reset deletes those projects
 * again. Before this hook existed, the LAST reset left the app bound to an
 * arbitrary fallback project — a user running the suite against their dev
 * session came back to "my open project has different scenes" (2026-07-25
 * report; it was a silent rebind to another real project, not data
 * corruption).
 *
 * POST /errantry/restore asks the app to switch back to whatever project
 * was bound before the suite's first fixture mount (captured main-side in
 * src/main/index.ts). Best-effort: an old app build without the route (404)
 * or a failed restore only warns — the suite result is already decided.
 */

const BRIDGE_URL = (process.env.ERRANTRY_BRIDGE_URL ?? 'http://127.0.0.1:7656').replace(/\/+$/, '');

export default async function globalTeardown(): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetch(`${BRIDGE_URL}/errantry/restore`, {
      method: 'POST',
      signal: controller.signal,
    });
    if (res.status === 204 || res.status === 200) {
      process.stdout.write('[errantry-pi-teardown] restored the pre-suite project binding\n');
    } else {
      process.stdout.write(
        `[errantry-pi-teardown] ⚠ restore returned HTTP ${res.status} — ` +
          `the app may still be bound to a test project (restart the app or reopen your project). ` +
          `A 404 means the running app predates the /errantry/restore route — restart the ERRANTRY boot.\n`,
      );
    }
  } catch (err) {
    process.stdout.write(
      `[errantry-pi-teardown] ⚠ restore failed (${err instanceof Error ? err.message : String(err)}) — ` +
        `reopen your project manually if the app is on a test fixture.\n`,
    );
  } finally {
    clearTimeout(timer);
  }
}
