/** S855: injected, owned-process lifecycle. No native launch implementation here. */
import type { ChildProcess } from 'child_process';
import { smokeRequested, type SmokeLayout } from '../packaged-smoke-guard';

export type SmokeLease = (() => void) & { dispose(): void };

export interface SmokeChild {
  process: ChildProcess;
  /** Opaque process/binary/start-time identity, verified by the external confinement adapter. */
  identity: string;
}
export interface SmokeLaunchIO {
  /** Check ALL ports; occupied/inspection failure rejects. Never attach, kill or select another port. */
  assertPortsFree(ports: readonly number[]): Promise<void>;
  /** Confined launch, including check-only children, readiness and identity verification. */
  launch(binary: string, layout: SmokeLayout): Promise<SmokeChild>;
  /** Synchronous cached ownership lease; false/throw on exited/replaced/unverified endpoint. */
  ownsEndpoint(child: SmokeChild, port: number): boolean;
  /** Bound termination of exactly this child AND its descendants; verify all exited or reject. */
  terminate(child: SmokeChild): Promise<void>;
}

export function smokeEnabled(): boolean { return smokeRequested(process.env); }
function refused(reason: string): never { throw new Error(`PACKAGED_SMOKE_REFUSED: ${reason}`); }

/** Adapter calls are bounded, and cleanup failure poisons this lifecycle permanently. */
export class PackagedSmokeLifecycle {
  private child: SmokeChild | null = null;
  private generation = 0;
  private revocations = new Set<() => void>();
  private pending: Promise<SmokeChild> | null = null;
  private failed: unknown = null;
  private stopping: Promise<void> | null = null;
  constructor(readonly layout: SmokeLayout, private readonly io: SmokeLaunchIO, private readonly timeoutMs = 10000, private readonly admitRpc?: (method: string, params: Record<string, unknown>) => void) {}

  private async bounded<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('PACKAGED_SMOKE_TIMEOUT')), this.timeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  private async cleanup(child: SmokeChild): Promise<void> {
    try { await this.bounded(this.io.terminate(child)); }
    catch (error) { this.failed = error; throw error; }
  }
  assertConnect(port: number): void {
    if (this.failed || this.stopping || !this.child || port !== 21850 || !this.io.ownsEndpoint(this.child, port)) {
      refused('connection requires the live owned core endpoint; attach/fallback forbidden');
    }
  }
  captureConnection(port: number, onRevoke?: () => void): SmokeLease {
    this.assertConnect(port);
    const child = this.child;
    const generation = this.generation;
    if (onRevoke) this.revocations.add(onRevoke);
    let disposed = false;
    const check = (): void => {
      try {
        if (disposed) refused('socket lease disposed');
        if (child !== this.child || generation !== this.generation) refused('socket incarnation revoked');
        this.assertConnect(port);
      } catch (error) { onRevoke?.(); throw error; }
    };
    return Object.assign(check, { dispose: (): void => {
      disposed = true;
      if (onRevoke) this.revocations.delete(onRevoke);
    } });
  }
  assertRpc(port: number, method: string, params: Record<string, unknown>): void {
    if (!this.admitRpc && !SAFE_RPC.has(method)) refused(`RPC ${method} not allowed; synthetic admission unavailable`);
    this.assertConnect(port);
    this.admitRpc?.(method, params);
  }
  start(kind: string, port: number, binary: string): Promise<SmokeChild> {
    if (kind !== 'core' || port !== 21850) return Promise.reject(new Error('PACKAGED_SMOKE_REFUSED: core profile and exact port required'));
    if (this.failed || this.stopping) return Promise.reject(new Error('PACKAGED_SMOKE_REFUSED: lifecycle failed or stopping'));
    if (this.pending) return this.pending;
    if (this.child) { this.assertConnect(port); return Promise.resolve(this.child); }
    const generation = this.generation;
    const work = async (): Promise<SmokeChild> => {
      await this.bounded(this.io.assertPortsFree(this.layout.ports));
      if (generation !== this.generation) refused('start cancelled before launch');
      // A timed-out/cancelled launch may still resolve later. Never adopt its child.
      let expired = false;
      try {
        const launch = this.io.launch(binary, this.layout).then(async child => {
          if (expired || generation !== this.generation) {
            await this.cleanup(child);
            refused('late child cleaned up after cancelled launch');
          }
          return child;
        });
        const child = await this.bounded(launch);
        try {
          if (generation !== this.generation || !child.identity || !child.process.pid || !this.io.ownsEndpoint(child, port)) {
            refused('launched child identity was not verified or start cancelled');
          }
        } catch (error) {
          await this.cleanup(child);
          throw error;
        }
        this.child = child;
        return child;
      } catch (error) {
        expired = true;
        // Refuse later starts after uncertain launch/identity failure. A late cleanup
        // is observed above; it never converts the failed start into success.
        this.failed = error;
        throw error;
      }
    };
    this.pending = work().finally(() => { this.pending = null; });
    return this.pending;
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    ++this.generation;
    for (const revoke of this.revocations) {
      try { revoke(); } catch (error) { this.failed = error; }
    }
    this.revocations.clear();
    const work = async (): Promise<void> => {
      if (this.pending) {
        try { await this.bounded(this.pending); } catch (error) { this.failed = error; }
      }
      const child = this.child;
      this.child = null; // revoke connection permission before cleanup starts
      if (child) await this.cleanup(child);
      if (this.failed) throw this.failed;
    };
    this.stopping = work().finally(() => { this.stopping = null; });
    return this.stopping;
  }
}

let runtime: PackagedSmokeLifecycle | null = null;
/** Future bootstrap join only. The early startup refusal is deliberately still present. */
export function installSmokeLifecycle(value: PackagedSmokeLifecycle): () => void {
  if (!smokeEnabled() || runtime) refused('smoke runtime already installed or mode absent');
  runtime = value;
  return () => { if (runtime === value) runtime = null; };
}
export function smokeLifecycle(): PackagedSmokeLifecycle {
  if (!runtime) refused('reviewed external confinement adapter unavailable');
  return runtime;
}
export function assertSmokeConnection(port: number): void {
  if (smokeEnabled()) smokeLifecycle().assertConnect(port);
}
/** Narrow bootstrap reads only; synthetic mutation coverage is a later reviewed adapter join. */
const SAFE_RPC = new Set(['system.ping', 'system.version', 'system.methods', 'transport.stop']);
export function assertSmokeRpc(port: number, method: string, params: Record<string, unknown> = {}): void {
  if (!smokeEnabled()) return;
  if (!runtime && !SAFE_RPC.has(method)) refused(`RPC ${method} not allowed; synthetic admission unavailable`);
  smokeLifecycle().assertRpc(port, method, params);
}

/** A socket/request stays bound to its original runtime and owned child incarnation. */
export function captureSmokeLease(port: number, onRevoke?: () => void): SmokeLease | null {
  if (!smokeEnabled()) return null;
  const owner = smokeLifecycle();
  const check = owner.captureConnection(port, onRevoke);
  const lease = (): void => {
    if (runtime !== owner) { onRevoke?.(); refused('runtime incarnation replaced'); }
    check();
  };
  return Object.assign(lease, { dispose: (): void => check.dispose() });
}
