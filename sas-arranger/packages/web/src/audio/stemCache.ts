/**
 * Stems on the phone (S-198): fetched and decoded once per content hash,
 * kept within a hard memory cap. The compressed web copy (the gateway's
 * Opus sidecar) is tried first and TRUSTED ONLY when its decoded length is
 * exactly the source's frame count — never the container's duration; any
 * mismatch or decode error falls back to the WAV. Decoded PCM is the memory
 * cost (frames × channels × 4 bytes): the stems the playhead's window needs
 * are pinned, everything else is evicted least-recently-used once the cache
 * passes its cap. Network and decoding are injected, so this is tested
 * without a browser.
 */

/** What decoding yields (an AudioBuffer satisfies it). */
export interface PcmBuffer {
  readonly length: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface StemSources {
  /** The WAVs: always there, the fallback. */
  wav: Record<string, string>;
  /** The gateway's compressed copies, with each one's exact frame count. */
  sidecars?: { format: string; urls: Record<string, string>; frames: Record<string, number>; sample_rates?: Record<string, number> } | null;
}

export interface StemCacheDeps {
  fetchBytes(url: string): Promise<ArrayBuffer>;
  decode(bytes: ArrayBuffer): Promise<PcmBuffer>;
  /** The decoding context's rate: a sidecar at another rate isn't compared, it's skipped. */
  sampleRate: number;
  /** Decoded bytes kept at most (default 150 MB). */
  capBytes?: number;
  /** A sidecar wasn't used (for a note / telemetry). */
  onFallback?(hash: string, reason: string): void;
}

export const DEFAULT_CAP_BYTES = 150 * 1024 * 1024;
export const bytesOf = (buffer: PcmBuffer): number => buffer.length * buffer.numberOfChannels * 4;

export class StemCache {
  private readonly entries = new Map<string, PcmBuffer>();
  private readonly loading = new Map<string, Promise<PcmBuffer | null>>();
  private pinned = new Set<string>();
  private total = 0;
  private sources: StemSources = { wav: {} };

  constructor(private readonly deps: StemCacheDeps) {}

  /** The presigned urls (they expire: hand in fresh ones whenever they're refetched). */
  setSources(sources: StemSources): void {
    this.sources = sources;
  }

  get bytes(): number {
    return this.total;
  }

  get cap(): number {
    return this.deps.capBytes ?? DEFAULT_CAP_BYTES;
  }

  /** A decoded stem, if it's here (marks it recently used). */
  get(hash: string): PcmBuffer | undefined {
    const buffer = this.entries.get(hash);
    if (buffer) {
      this.entries.delete(hash);
      this.entries.set(hash, buffer);
    }
    return buffer;
  }

  has(hash: string): boolean {
    return this.entries.has(hash);
  }

  /** Decode a stem (once; concurrent calls share the load). Null: neither copy could be used. */
  load(hash: string): Promise<PcmBuffer | null> {
    const ready = this.get(hash);
    if (ready) return Promise.resolve(ready);
    const pending = this.loading.get(hash);
    if (pending) return pending;
    const job = this.fetchAndDecode(hash)
      .then((buffer) => {
        if (buffer) this.insert(hash, buffer);
        return buffer;
      })
      .finally(() => this.loading.delete(hash));
    this.loading.set(hash, job);
    return job;
  }

  /** The stems the playhead's window needs: kept; then evict the rest down to the cap. */
  pin(hashes: Iterable<string>): void {
    this.pinned = new Set(hashes);
    this.evict();
  }

  private async fetchAndDecode(hash: string): Promise<PcmBuffer | null> {
    const side = this.sources.sidecars;
    const url = side?.urls[hash];
    const expected = side?.frames[hash];
    if (url && expected !== undefined) {
      const rate = side?.sample_rates?.[hash];
      if (rate !== undefined && rate !== this.deps.sampleRate) {
        this.deps.onFallback?.(hash, `sidecar at ${rate} Hz, decoding at ${this.deps.sampleRate} Hz`);
      } else {
        try {
          const buffer = await this.deps.decode(await this.deps.fetchBytes(url));
          if (buffer.length === expected) return buffer;
          this.deps.onFallback?.(hash, `sidecar decoded to ${buffer.length} frames, the stem has ${expected}`);
        } catch (error) {
          this.deps.onFallback?.(hash, `sidecar failed: ${(error as Error).message ?? error}`);
        }
      }
    }
    const wav = this.sources.wav[hash];
    if (!wav) return null;
    try {
      return await this.deps.decode(await this.deps.fetchBytes(wav));
    } catch {
      return null;
    }
  }

  private insert(hash: string, buffer: PcmBuffer): void {
    if (this.entries.has(hash)) return;
    this.entries.set(hash, buffer);
    this.total += bytesOf(buffer);
    this.evict();
  }

  /** Least-recently-used first, never a pinned stem, until under the cap. */
  private evict(): void {
    if (this.total <= this.cap) return;
    for (const [hash, buffer] of this.entries) {
      if (this.total <= this.cap) break;
      if (this.pinned.has(hash)) continue;
      this.entries.delete(hash);
      this.total -= bytesOf(buffer);
    }
  }
}
