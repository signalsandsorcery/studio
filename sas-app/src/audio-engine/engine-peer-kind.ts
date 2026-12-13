/**
 * S-484 r2 (legacy check NIT 1): whether the manager spawned the engine core on a port. The request writer keys
 * `corr` off THIS (the process its socket's port now belongs to), never off the process-wide active profile. Set just
 * before a spawn, cleared when that process exits; an unknown port is "not the core" (no `corr` is sent to it).
 * S-880 P10b: the core is the only engine the manager spawns, so it is the only kind.
 */

export type EnginePeerKind = 'core';

const byPort = new Map<number, { kind: EnginePeerKind; owner: number }>();
let nextOwner = 1;

/** The manager is about to spawn the core on `port`; returns a token for {@link clearEnginePeerKind}. */
export function noteEnginePeerKind(port: number, kind: EnginePeerKind = 'core'): number {
  const owner = nextOwner++;
  byPort.set(port, { kind, owner });
  return owner;
}

/** That process exited: forget it, unless a newer spawn on the port already replaced it. */
export function clearEnginePeerKind(port: number, owner: number): void {
  if (byPort.get(port)?.owner === owner) byPort.delete(port);
}

export function enginePeerKind(port: number): EnginePeerKind | null {
  return byPort.get(port)?.kind ?? null;
}

export function __resetEnginePeerKindsForTesting(): void {
  byPort.clear();
}
