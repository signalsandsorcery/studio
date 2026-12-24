/**
 * Port utilities for finding available TCP ports at runtime.
 *
 * Used by AudioEngineManager to find an open port before spawning
 * the C++ audio engine binary.
 */

import * as net from 'net';
import { IDENTITY } from '../shared/app-identity';

const PREFERRED_PORT = IDENTITY.ports.engine;
const PORT_RANGE_SIZE = 13; // 9998–10010

/**
 * Check if a port is available by attempting to bind a TCP server.
 * Cross-platform (macOS, Linux, Windows).
 */
export function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        // Other errors (permission denied, etc.) — treat as unavailable
        resolve(false);
      }
    });

    server.once('listening', () => {
      server.close(() => resolve(true));
    });

    server.listen(port, '127.0.0.1');
  });
}

/**
 * Find an available port starting from the preferred port.
 * Scans a small range (9998–10010) to avoid conflicts.
 *
 * @returns The first available port, or throws if none found.
 */
export async function findAvailablePort(
  preferredPort: number = PREFERRED_PORT
): Promise<number> {
  for (let offset = 0; offset < PORT_RANGE_SIZE; offset++) {
    const port = preferredPort + offset;
    if (await isPortAvailable(port)) {
      return port;
    }
    console.log(`[PortUtils] Port ${port} is occupied, trying next...`);
  }

  const rangeEnd = preferredPort + PORT_RANGE_SIZE - 1;
  throw new Error(
    `No available port found in range ${preferredPort}–${rangeEnd}. ` +
      `Free one of these ports or set SAS_AUDIO_ENGINE_PORT to a specific port.`
  );
}
