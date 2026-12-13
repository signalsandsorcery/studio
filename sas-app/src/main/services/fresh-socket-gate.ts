import { assertSmokeRpc } from './packaged-smoke-lifecycle';
/**
 * S-701: the trial allowlist on FRESH sockets. The shared engine client gates every request in
 * engine-client-core.ts `sendRequestUnmarked`; three writers open their own socket instead, and each asks this ONE
 * decision before it constructs the socket, so a refused request opens no connection and writes no byte:
 *   - engine-handshake.ts `requestOverFreshSocket`: the start's `system.version` / `system.methods`, and the
 *     Diagnostics sender (`system.logInfo`, `system.setLog`);
 *   - audio-engine-manager.ts `openPingSocket`: `system.ping` (waitForReady, the S-327 fallback, the port-in-use check);
 *   - audio-engine-manager.ts `sendGracefulShutdown`: `transport.stop`.
 * The rule is the shared client's: every peer (the core, an unknown or an unnoted port) gets {@link coreMethodGate}
 * (fail closed). With the allowlist off (unset, packaged, no Electron app) that returns its constant pass, so nothing
 * a writer sends changes. S-880 P10b: the C++ engine's pass-through is gone with that engine. A test (fresh-socket-trial.s701.test.ts) fails when a fourth
 * fresh-socket JSON-RPC writer appears under src/ without this gate.
 */
import { coreMethodGate, type TrialGate } from './trial-core-guards';

/** The writers, as named in the refusal line. */
export type FreshSocketSite = 'handshake' | 'ping' | 'graceful-shutdown';

/**
 * Ask before opening a fresh socket to `port` for `method`. Refused: one error line naming the site (on top of the
 * guard's own line), and the caller opens nothing. Sent: the caller reports the write (`written` / `unsent`) and the
 * reply (`replied`), as the shared client does.
 */
export function freshSocketGate(port: number, method: string, params: Record<string, unknown>, site: FreshSocketSite): TrialGate {
  assertSmokeRpc(port, method, params);
  const gate = coreMethodGate(method, params);
  if (gate.refused) {
    console.error(`[FreshSocketGate] ${site}: ${method} to port ${port} refused before any socket opened: ${gate.refused.data.details.reason}`);
  }
  return gate;
}
