/**
 * Whether this app has the tool port (the MCP server's, which assistants are set to), for the user to read.
 *
 * The port is one for the whole computer. Where a second person is signed in with their own copy of the app open, that
 * copy has the port, and an assistant set to it works in that copy's song. So a start that finds the port taken is kept
 * here and shown in the settings, not only logged.
 */
import type { ToolPortStatus } from '../../shared/types/tool-port';

const PROBE_TIMEOUT_MS = 2_000;
let status: ToolPortStatus = { state: 'closed' };

export const toolPortStatus = (): ToolPortStatus => status;

/** Whether the server on `port` says that it is a copy of this app (`/health`). */
async function heldByStudio(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return ((await r.json()) as { server?: unknown } | null)?.server === 'native-mcp';
  } catch {
    return false;
  }
}

/** Starts the tool server and keeps what came of it. Throws what the start threw. */
export async function openToolPort(server: { start: () => Promise<void>; getPort: () => number }): Promise<void> {
  const port = server.getPort();
  try {
    await server.start();
    status = { state: 'open', port };
  } catch (err: unknown) {
    const taken = (err as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE';
    status = taken ? { state: 'taken', port, byStudio: await heldByStudio(port) } : { state: 'closed' };
    throw err;
  }
}
