/**
 * Port Registry - Shared state for the active audio engine port.
 *
 * Set by AudioEngineManager after discovering an available port,
 * read by getSharedEngine() when creating a connection.
 */

import { IDENTITY } from '../shared/app-identity';

const DEFAULT_PORT = IDENTITY.ports.engine;

let activePort: number = DEFAULT_PORT;

export function getAudioEnginePort(): number {
  return activePort;
}

export function setAudioEnginePort(port: number): void {
  activePort = port;
}
