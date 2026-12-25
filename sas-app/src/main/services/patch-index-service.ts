/**
 * Patch index service — local semantic search over Surge XT patches.
 *
 * Loads the index pack produced by sas-patch-service (scripts/export_client_pack.py):
 * per-patch pooled CLAP vectors + per-observation (probe) vectors + metadata with
 * fxp content hashes. Intersects the pack against the patches actually present on
 * this machine (the user's installed Surge XT library + the app's bundled presets),
 * then ranks by cosine similarity against a query vector supplied by the caller
 * (the gateway's /v1/embed/text endpoint — this service never runs ML).
 *
 * Design decisions (see sas-patch-service/eval/FINDINGS.md):
 *  - NO categorical filtering: open retrieval over everything available; register/
 *    probe weighting are the guardrails.
 *  - Shuffle = softmax-weighted sample WITHOUT replacement from the top-N
 *    (same idiom as the SDK's pickTopKWeighted), never a revert to random.
 */

import * as crypto from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseFxp, encodePluginStateB64 } from './surge-state-wrapper';

export interface PatchIndexRow {
  idx: number;
  sha256: string | null;
  id: string;
  name: string;
  category: string;
  source: 'bundled' | 'factory' | 'third_party';
  author: string;
  /** probe id → row index into the observation vector matrix */
  obs: Record<string, number>;
}

export interface RankedPatch {
  row: PatchIndexRow;
  score: number;
  bestProbe: string;
}

export interface PatchIndexStatus {
  packLoaded: boolean;
  packPatchCount: number;
  availablePatchCount: number;
  model: string | null;
}

interface PackManifest {
  schema: string;
  model: string;
  dims: number;
  patchCount: number;
  obsCount: number;
  probes: string[];
}

interface HashCacheEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
}

const DEFAULT_TOP_N = 16;
const DEFAULT_TEMPERATURE = 0.3;
const RERANK_POOL_FACTOR = 5;

/** Platform locations of the Surge XT installed content (factory + third-party). */
export function defaultSurgeLibraryDirs(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'darwin') {
    return [
      '/Library/Application Support/Surge XT/patches_factory',
      '/Library/Application Support/Surge XT/patches_3rdparty',
    ];
  }
  if (platform === 'win32') {
    const programData = process.env.PROGRAMDATA ?? 'C:\\ProgramData';
    return [
      path.join(programData, 'Surge XT', 'patches_factory'),
      path.join(programData, 'Surge XT', 'patches_3rdparty'),
    ];
  }
  return [
    '/usr/share/surge-xt/patches_factory',
    '/usr/share/surge-xt/patches_3rdparty',
  ];
}

export interface PatchIndexServiceOptions {
  /** Directory containing manifest.json / patches.jsonl / pooled.f32 / obs.f32 */
  packDir: string;
  /** Directories scanned (recursively) for .fxp files to intersect against. */
  surgeLibraryDirs?: string[];
  /** Where the fxp hash cache json lives (defaults to packDir). */
  cacheDir?: string;
}

export class PatchIndexService {
  private readonly packDir: string;
  private readonly surgeLibraryDirs: string[];
  private readonly cachePath: string;

  private manifest: PackManifest | null = null;
  private rows: PatchIndexRow[] = [];
  private pooled: Float32Array = new Float32Array(0);
  private obs: Float32Array = new Float32Array(0);
  private localFxpBySha = new Map<string, string>();
  private availableIdx: number[] = [];
  private initPromise: Promise<void> | null = null;

  constructor(options: PatchIndexServiceOptions) {
    this.packDir = options.packDir;
    this.surgeLibraryDirs =
      options.surgeLibraryDirs ??
      (process.env.SAS_SURGE_LIBRARY_DIRS
        ? process.env.SAS_SURGE_LIBRARY_DIRS.split(path.delimiter).filter(Boolean)
        : defaultSurgeLibraryDirs());
    this.cachePath = path.join(options.cacheDir ?? options.packDir, 'fxp-hash-cache.json');
  }

  /** Idempotent; safe to call eagerly at startup and lazily before first use. */
  initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize().catch((err: unknown) => {
        this.initPromise = null; // allow retry (e.g. pack installed later)
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    this.manifest = JSON.parse(
      await fs.readFile(path.join(this.packDir, 'manifest.json'), 'utf8'),
    ) as PackManifest;

    const lines = (await fs.readFile(path.join(this.packDir, 'patches.jsonl'), 'utf8'))
      .split('\n')
      .filter((l) => l.trim().length > 0);
    this.rows = lines.map((l) => JSON.parse(l) as PatchIndexRow);

    this.pooled = await this.readF32(path.join(this.packDir, 'pooled.f32'));
    this.obs = await this.readF32(path.join(this.packDir, 'obs.f32'));
    const dims = this.manifest.dims;
    if (this.pooled.length !== this.rows.length * dims) {
      throw new Error(
        `pack corrupt: pooled length ${this.pooled.length} != ${this.rows.length}×${dims}`,
      );
    }

    this.localFxpBySha = await this.scanLocalLibrary();
    this.availableIdx = this.rows
      .filter((r) => r.sha256 !== null && this.localFxpBySha.has(r.sha256))
      .map((r) => r.idx);
  }

  private async readF32(filePath: string): Promise<Float32Array> {
    const buf = await fs.readFile(filePath);
    // copy to an aligned buffer — Buffer slices may be unaligned for Float32Array views
    const aligned = buf.byteOffset % 4 === 0
      ? buf
      : Buffer.from(buf);
    return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.length / 4);
  }

  private async scanLocalLibrary(): Promise<Map<string, string>> {
    let cache: Record<string, HashCacheEntry> = {};
    try {
      const read: unknown = JSON.parse(await fs.readFile(this.cachePath, 'utf8'));
      // The list stays for good, so one that is damaged is made again, not met at every start.
      if (read && typeof read === 'object') cache = read as Record<string, HashCacheEntry>;
    } catch {
      cache = {};
    }

    const bySha = new Map<string, string>();
    const nextCache: Record<string, HashCacheEntry> = {};
    let hashed = 0;
    // The pack CARRIES curated generated patches (no file exists on user machines
    // otherwise) — its generated/ dir is scanned exactly like the Surge library,
    // so hash-intersection resolves generated rows with zero special-casing.
    const scanDirs = [...this.surgeLibraryDirs, path.join(this.packDir, 'generated')];
    for (const dir of scanDirs) {
      const files = await this.collectFxpFiles(dir);
      for (const file of files) {
        try {
          const stat = await fs.stat(file);
          const cached = cache[file];
          let sha: string;
          if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
            sha = cached.sha256;
          } else {
            sha = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
            hashed += 1;
          }
          nextCache[file] = { size: stat.size, mtimeMs: stat.mtimeMs, sha256: sha };
          if (!bySha.has(sha)) {
            bySha.set(sha, file);
          }
        } catch {
          // unreadable file — skip; intersection just won't include it
        }
      }
    }
    if (hashed === 0 && Object.keys(nextCache).length === Object.keys(cache).length) return bySha;
    try {
      await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
      await fs.writeFile(this.cachePath, JSON.stringify(nextCache));
    } catch {
      // cache is an optimization only
    }
    return bySha;
  }

  private async collectFxpFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out; // dir absent (Surge not installed / different platform)
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.collectFxpFiles(full)));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.fxp')) {
        out.push(full);
      }
    }
    return out;
  }

  getStatus(): PatchIndexStatus {
    return {
      packLoaded: this.manifest !== null,
      packPatchCount: this.rows.length,
      availablePatchCount: this.availableIdx.length,
      model: this.manifest?.model ?? null,
    };
  }

  /** Rank available patches against an L2-normalized query vector.
   * `probeWeights` biases the rerank toward probes matching the part's register/
   * articulation (e.g. bass-riff for a low short part); default = best of all. */
  rank(
    queryVec: Float32Array,
    options: { limit?: number; probeWeights?: Record<string, number> } = {},
  ): RankedPatch[] {
    if (!this.manifest) {
      return [];
    }
    const dims = this.manifest.dims;
    if (queryVec.length !== dims) {
      throw new Error(`query vector dims ${queryVec.length} != index dims ${dims}`);
    }
    const limit = options.limit ?? 8;

    // stage 1: pooled cosine over available patches
    const stage1: Array<{ idx: number; pooled: number }> = this.availableIdx.map((idx) => {
      let dot = 0;
      const base = idx * dims;
      for (let d = 0; d < dims; d++) {
        dot += this.pooled[base + d] * queryVec[d];
      }
      return { idx, pooled: dot };
    });
    stage1.sort((a, b) => b.pooled - a.pooled);

    // stage 2: probe-aware rerank of the head
    const pool = stage1.slice(0, Math.max(limit * RERANK_POOL_FACTOR, 40));
    const ranked: RankedPatch[] = pool.map(({ idx, pooled }) => {
      const row = this.rows[idx];
      let best = -Infinity;
      let bestProbe = '';
      for (const [probe, obsIdx] of Object.entries(row.obs)) {
        const weight = options.probeWeights?.[probe] ?? 1;
        if (weight <= 0) continue;
        let dot = 0;
        const base = obsIdx * dims;
        for (let d = 0; d < dims; d++) {
          dot += this.obs[base + d] * queryVec[d];
        }
        const weighted = dot * weight;
        if (weighted > best) {
          best = weighted;
          bestProbe = probe;
        }
      }
      const score = best === -Infinity ? pooled : 0.5 * pooled + 0.5 * best;
      return { row, score, bestProbe };
    });
    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, limit);
  }

  /**
   * The 🎲 semantics: softmax-weighted sample (temperature-controlled) from the
   * top-N ranked patches, excluding already-tried ids — same idiom as the SDK's
   * pickTopKWeighted. Returns null when nothing is available.
   */
  sampleForShuffle(
    queryVec: Float32Array,
    options: {
      excludeIds?: ReadonlySet<string>;
      topN?: number;
      temperature?: number;
      probeWeights?: Record<string, number>;
      rng?: () => number;
    } = {},
  ): RankedPatch | null {
    const topN = options.topN ?? DEFAULT_TOP_N;
    const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    const rng = options.rng ?? Math.random;
    const exclude = options.excludeIds ?? new Set<string>();

    // over-fetch so exclusions don't starve the pool
    const ranked = this.rank(queryVec, {
      limit: topN + exclude.size,
      probeWeights: options.probeWeights,
    }).filter((r) => !exclude.has(r.row.id));
    const pool = ranked.slice(0, topN);
    if (pool.length === 0) {
      return null;
    }
    const maxScore = pool[0].score;
    const weights = pool.map((r) => Math.exp((r.score - maxScore) / temperature));
    const total = weights.reduce((a, b) => a + b, 0);
    let roll = rng() * total;
    for (let i = 0; i < pool.length; i++) {
      roll -= weights[i];
      if (roll <= 0) {
        return pool[i];
      }
    }
    return pool[pool.length - 1];
  }

  /** Resolve a ranked patch to the applyable the legacy engine <PLUGIN> state blob
   * (the exact shape engine.setPluginState consumes), reading the local fxp. */
  async getPatchState(row: PatchIndexRow): Promise<string | null> {
    if (!row.sha256) {
      return null;
    }
    const fxpPath = this.localFxpBySha.get(row.sha256);
    if (!fxpPath) {
      return null;
    }
    const { chunk } = parseFxp(await fs.readFile(fxpPath));
    return encodePluginStateB64(chunk);
  }
}

// ---- singleton wiring ------------------------------------------------------

let instance: PatchIndexService | null = null;

/** Pack location: SAS_PATCH_INDEX_DIR (dev override) or the PackDownloadService
 * install root for 'sas-patch-index-pack' (<userData>/sample-packs/patch-index).
 * A missing/uninstalled pack is fine — initialize() fails soft and semantic
 * retrieval no-ops until the pack is downloaded. Electron-adjacent modules are
 * imported lazily so tests can use the class directly. */
export function getPatchIndexService(): PatchIndexService {
  if (!instance) {
    let packDir = process.env.SAS_PATCH_INDEX_DIR;
    let cacheDir = os.tmpdir();
    if (!packDir) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { PackDownloadService } = require('./pack-download-service') as
        typeof import('./pack-download-service');
      packDir = PackDownloadService.getSampleRoot('sas-patch-index-pack') ?? undefined;
      // The hashes of the installed patches (3,000 files, 230 MB with the full library) take seconds to make, so they
      // stay in the app's own folder: beside the packs, as an update of the pack replaces the pack's folder.
      if (packDir) cacheDir = path.join(path.dirname(path.dirname(packDir)), 'patch-index-cache');
    }
    if (!packDir) {
      // registry misconfiguration — construct against a never-existing dir so
      // the service stays inert rather than throwing at wiring time
      packDir = path.join(os.tmpdir(), 'sas-patch-index-missing');
    }
    instance = new PatchIndexService({
      packDir,
      cacheDir: process.env.SAS_PATCH_INDEX_CACHE_DIR ?? cacheDir,
    });
  }
  return instance;
}

export function resetPatchIndexServiceForTests(): void {
  instance = null;
}
