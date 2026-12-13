/**
 * S-643: a fake engine core for the render-cache, mastering and measurement tools. Over the hosting fake it adds:
 *   - `meta.patch` on a scene (the hosting fake serves tracks), so `app.renderConfig` is a real intent;
 *   - `scene.renderOnly` (render.rs + S-643 RM2): a WAV in the cache folder, its reply's `basis` and `record`;
 *   - the render-cache wire (render_cache.rs): `render.list` (newest first, `fresh` unless flagged or the scene's
 *     basis moved), `render.markStale`, `render.cleanupStale`, `render.setMastering` (the part's name and the token
 *     checked, the part renamed over the WAV), `scene.renderBasis`, and the D27 cache (`entity.getCache` /
 *     `entity.putData {persist: "cache"}`).
 * The scene basis here is a hash of the scene's tracks' levels and the options' bars (enough for a fader to stale it).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { PerformanceDeckRenderOptions, PerformanceDeckRenderResult } from '../../../../audio-engine/engine-client';
import type { CoreRenderCacheEngine, CoreRenderCacheMethod } from '../../core-render-records';
import { FakeAnimateCore } from './core-animate-fake';

type Json = Record<string, unknown>;

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

interface FakeRecord {
  name: string;
  sceneId: string;
  file: string;
  basis: string;
  options: Json;
  stale: boolean;
  mastering: unknown;
  token: string;
  at: number;
  size: number;
}

export class FakeRenderCore extends FakeAnimateCore implements CoreRenderCacheEngine {
  readonly renders: Array<{ sceneId: string; options: Json }> = [];
  readonly cacheCalls: Array<{ method: string; params: Json }> = [];
  readonly records = new Map<string, FakeRecord>();
  readonly entityCache = new Map<string, unknown>();
  /** The next render answers this failure. */
  failRender: string | null = null;
  /** The next render records nothing (the core's record write failed). */
  noRecord = false;
  private clock = 1;

  constructor(private readonly cache: string) {
    super();
  }

  /** The scene's raw JSON (for meta). */
  sceneJson(id: string): Json | null {
    return this.scene(id);
  }

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'meta.patch' && (p.target as Json).kind === 'scene') {
      const target = p.target as Json;
      const s = this.scene(String(target.id));
      if (!s) return fail('NOT_FOUND', 'no scene', { kind: 'scene', value: target.id });
      const meta = { ...((s.meta as Json | undefined) ?? {}) };
      for (const [k, v] of Object.entries(p.set as Json)) meta[k] = v;
      for (const k of p.remove as string[]) delete meta[k];
      if (JSON.stringify(meta) === JSON.stringify(s.meta ?? {})) return fail('UNCHANGED', 'unchanged');
      s.meta = meta;
      return { scope: [`scene:${String(target.id)}:meta`], result: {} };
    }
    return super.apply(command, p);
  }

  /** The fake's scene basis: the tracks' levels and the options' bars. */
  basisOf(sceneId: string, options: Json): string | null {
    const s = this.scene(sceneId);
    if (!s) return null;
    const levels = (s.tracks as Json[]).map((t) => t.levelDb);
    return crypto.createHash('sha256').update(JSON.stringify({ levels, bars: options.loopBars ?? null })).digest('hex');
  }

  private tokenOf(file: string): string {
    const st = fs.statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  }

  async sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<PerformanceDeckRenderResult>> {
    const o = JSON.parse(JSON.stringify(options ?? {})) as Json;
    this.renders.push({ sceneId, options: o });
    if (this.failRender) {
      const why = this.failRender;
      this.failRender = null;
      return { ok: true, data: { success: false, outputPath: '', errorMessage: why, durationSeconds: 0, fileSizeBytes: 0 } };
    }
    const name = `${sceneId}_${String(o.loopBars ?? 4)}.wav`;
    const file = path.join(this.cache, name);
    fs.writeFileSync(`${file}.new`, Buffer.from(`RIFF raw render ${this.renders.length}`));
    fs.renameSync(`${file}.new`, file);
    const basis = this.basisOf(sceneId, o);
    let record: { name: string; token: string } | null = null;
    if (this.noRecord) {
      this.noRecord = false;
    } else {
      const token = this.tokenOf(file);
      this.records.set(name, { name, sceneId, file, basis: basis ?? '', options: o, stale: false, mastering: null, token, at: this.clock++, size: fs.statSync(file).size });
      record = { name, token };
    }
    return { ok: true, data: { success: true, outputPath: file, durationSeconds: 4, fileSizeBytes: fs.statSync(file).size, peakDb: -6, appliedTrimDb: 0, basis, record } };
  }

  private fresh(r: FakeRecord): boolean {
    return !r.stale && this.basisOf(r.sceneId, r.options) === r.basis;
  }

  private entry(r: FakeRecord): Json {
    return {
      name: r.name,
      sceneId: r.sceneId,
      outputPath: r.file,
      basis: r.basis,
      fresh: this.fresh(r),
      stale: r.stale,
      sampleRate: 48_000,
      bitDepth: 24,
      bars: Number(r.options.loopBars ?? 4),
      bpm: Number(r.options.bpm ?? 120),
      durationSeconds: 4,
      fileSizeBytes: r.size,
      renderedAtMs: r.at,
      mastering: r.mastering,
      token: r.token,
    };
  }

  async coreRenderCacheCall(method: CoreRenderCacheMethod, params: Json): Promise<BridgeResult<unknown>> {
    this.cacheCalls.push({ method, params: JSON.parse(JSON.stringify(params)) as Json });
    const all = [...this.records.values()].sort((a, b) => b.at - a.at);
    switch (method) {
      case 'render.list': {
        const scene = typeof params.sceneId === 'string' ? params.sceneId : null;
        const fresh = all.map((r) => this.fresh(r));
        const stats = {
          totalCount: all.length,
          staleCount: fresh.filter((f) => !f).length,
          totalSizeBytes: all.reduce((n, r) => n + r.size, 0),
          staleSizeBytes: all.filter((_, i) => !fresh[i]).reduce((n, r) => n + r.size, 0),
        };
        return { ok: true, data: { entries: all.filter((r) => scene === null || r.sceneId === scene).map((r) => this.entry(r)), stats } };
      }
      case 'render.markStale': {
        const mine = all.filter((r) => r.sceneId === params.sceneId);
        let marked = 0;
        for (const r of mine) {
          if (!r.stale) {
            r.stale = true;
            marked++;
          }
        }
        let deleted = false;
        if (params.deleteFile === true && mine[0]) {
          fs.rmSync(mine[0].file, { force: true });
          this.records.delete(mine[0].name);
          deleted = true;
        }
        return { ok: true, data: { markedCount: marked, deleted } };
      }
      case 'render.cleanupStale': {
        let n = 0;
        let freed = 0;
        for (const r of all) {
          if (this.fresh(r)) continue;
          fs.rmSync(r.file, { force: true });
          this.records.delete(r.name);
          n++;
          freed += r.size;
        }
        return { ok: true, data: { deletedCount: n, freedBytes: freed } };
      }
      case 'render.setMastering': {
        const r = this.records.get(String(params.name));
        if (!r) return fail('NOT_FOUND', `no render record ${String(params.name)}`);
        const part = String(params.part);
        // render_cache.rs: one plain name `<name>.mastering-<pid>.tmp`, in the cache folder
        if (part.includes('/') || !/^.+\.mastering-[0-9]+\.tmp$/.test(part) || !part.startsWith(`${r.name}.mastering-`)) {
          return fail('RENDER_PATH_REFUSED', `the mastering part is not \`${r.name}.mastering-<pid>.tmp\` in the render cache: ${part}`);
        }
        if (params.token !== r.token) return fail('RENDER_RECORD_CONFLICT', 'the render was replaced', { token: r.token });
        fs.renameSync(path.join(this.cache, part), r.file);
        r.token = this.tokenOf(r.file);
        r.mastering = params.mastering;
        r.size = fs.statSync(r.file).size;
        return { ok: true, data: { token: r.token, fileSizeBytes: r.size } };
      }
      case 'scene.renderBasis': {
        const items = params.items as Array<{ sceneId: string; options: Json }>;
        return { ok: true, data: { bases: items.map((i) => {
          const b = this.basisOf(i.sceneId, i.options);
          return b ? { basis: b, renderLaw: 1 } : null;
        }) } };
      }
      case 'entity.getCache': {
        const t = params.target as Json;
        const values: Json = {};
        for (const k of params.keys as string[]) values[k] = this.entityCache.get(`${String(t.kind)}:${String(t.id)}:${k}`) ?? null;
        return { ok: true, data: { values } };
      }
      case 'entity.putData': {
        const t = params.target as Json;
        this.entityCache.set(`${String(t.kind)}:${String(t.id)}:${String(params.key)}`, params.value);
        return { ok: true, data: { cached: true } };
      }
      default:
        return fail('METHOD_NOT_FOUND', method);
    }
  }
}
