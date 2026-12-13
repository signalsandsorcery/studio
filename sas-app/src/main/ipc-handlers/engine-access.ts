import { getSharedEngine, type EngineClient } from '../../audio-engine/engine-client';

/**
 * Get the shared EngineClient singleton.
 * Uses the centralized singleton from audio-engine to ensure all code
 * (IPC handlers, MCP tools, bridges) uses the same connection.
 *
 * Extracted from ipc.ts (god-file split W8) so the per-namespace ipc-handlers/*
 * modules reach the engine the same way ipc.ts does.
 */
export async function getEngineForTransport(): Promise<EngineClient> {
  return getSharedEngine();
}
