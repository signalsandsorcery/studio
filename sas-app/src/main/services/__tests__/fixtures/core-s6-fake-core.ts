/**
 * S-496 (L5 S6): the S4 fake core plus the C-8 / D32 wire, over the S3 fixture project "Song", in the core's shapes
 * (`~/sas-lab/sas-engine-core` `l2-package` f6ee007):
 *   - intents `scene.setChords {sceneId, chords}`, `scene.setKey {sceneId, key}`, `scene.setKind {sceneId, kind}`,
 *     `meta.patch {target, set, remove}` (same value -> `{changed: false, headSeq}`; scopes `scene:<id>:chords` ...);
 *     S-674 part A: `track.setAltGroup {trackId, altGroupId, altOrder}` (the typed pair) and a set of `app.altGroup` refused;
 *     `metaLimitBytes` makes a meta patch past it `MODEL_LIMIT_EXCEEDED {kind: "meta"}` (the whole batch refused);
 *   - `entity.getData {target, keys}` -> `{values, refs, pending, missing}`;
 *   - `journal.get` / `journal.put {body, ifSha?}` and `pluginData.get` / `pluginData.put` (arrangement scope): CAS on
 *     `ifSha` (`SIDE_CONFLICT {sha}`), answered at acceptance `{sha, committed: false}`; {@link FakeCoreS6.commit}
 *     publishes `event.projectCommitted` then one `event.sideFileChanged {path, sha, committed: true, generation}` per
 *     path written since the last commit (only the last sha: puts coalesce); `failCommit` publishes
 *     `{committed: false, failed: true}` instead;
 *   - `project.resolveIdentity {keep}` -> `{success, projectId, identity}` (`resolveTo` decides the answer).
 *   - S-527 (`s506-aclip` 02cc131 `control.rs` `project_empty_trash`): `project.emptyTrash {confirm: true}` ->
 *     `{success: true, files, bytes}`; params other than exactly `{confirm: true}` INVALID_PARAMS, a switch waiting
 *     ENGINE_BUSY `{retryable: true, why: "closing"}`, no project NO_PROJECT, read-only READ_ONLY `{why}`, a failed
 *     deletion TRASH_NOT_EMPTIED `{why}`. The trash is {@link FakeCoreS6.trash} (name -> bytes).
 *   - S-655 (`data.rs` `data_put` / `data_get`, `entity_data.rs` `check_value` / `scan`): `data.put {value}` ->
 *     `{ref, blobs, ids, warnings}` into {@link FakeCoreS6.store} (`data/<sha>.json` -> value); `data.get {refs}` ->
 *     `{values: {ref: value}, missing}` (a ref the store does not hold is `missing`). Every data value is capped at
 *     {@link FakeCoreS6.valueLimitBytes} (D27's 1 MiB: `MODEL_LIMIT_EXCEEDED {kind: "data", limit, count}`), and the
 *     `data/` paths its strings name are its entry's `blobs`; a value naming a path the store does not hold is refused
 *     `BLOB_MISSING {pointer, ref}`. {@link FakeCoreS6.gc} models D27's GC: a blob survives when the document or a kept
 *     log line names it (as a ref or in `blobs`).
 * Nothing opens a socket or touches the disk, except that {@link FakeCoreS6.trashDir}, when a test sets it, is the
 * package's real `trash/` folder the empty deletes (as the core's writer does).
 */

import { createHash } from 'crypto';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreAppDataEngine, CoreAppDataMethod } from '../../core-app-data';
import { makeCoreAppDataClient, pluginDataPath, _setCoreAppDataClientForTests } from '../../core-app-data';
import { FakeCore, installFakeCore, uninstallFakeCore } from './core-s4-fake-core';
import type { CoreProjectState } from '../../core-project-state';

type Json = Record<string, unknown>;

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

function sha(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class FakeCoreS6 extends FakeCore implements CoreAppDataEngine {
  /** Data values by `<targetKey>\u0000<key>` (what entity.getData serves). */
  readonly data = new Map<string, unknown>();
  /** Side files by package path: the bytes' sha and the value. */
  readonly side = new Map<string, { sha: string; value: unknown }>();
  /** Paths written since the last commit (their latest sha). */
  private dirtySides = new Map<string, string>();
  generation = 1;
  /** A meta patch whose set values exceed this many bytes is MODEL_LIMIT_EXCEEDED {kind: meta}. */
  metaLimitBytes = Infinity;
  /** The next app-data call answers this refusal instead (once). */
  failNextAppData: { method: string; errorCode: string; error: string; details?: unknown } | null = null;
  /** Runs before the next journal.put's CAS (another writer landing mid-call). */
  beforeJournalPut: (() => void) | null = null;
  /** B1: keys answered `missing` (it did not fit the reply) the next N times they are read. */
  readonly missingTimes = new Map<string, number>();
  /** B1: keys whose latest accepted write is still queued on the core (`pending`; its value the request's). */
  readonly pendingKeys = new Set<string>();
  /** B2: the undo class stored with each key's entry (a write of the other class is INVALID_PARAMS /undo). */
  readonly undoClass = new Map<string, boolean>();
  /** When set, entity.putData waits for this before answering (a write in flight at a close). */
  holdPutData: Promise<void> | null = null;
  /** S-527: the package's `trash/` entries (name -> bytes). */
  readonly trash = new Map<string, number>();
  /** S-527: when set, emptyTrash also deletes every file in this folder (a test's package `trash/`). */
  trashDir: string | null = null;
  /** S-527: a project switch is waiting (the close barrier). */
  switchWaiting = false;
  /** S-527: no project is open in the core. */
  noProject = false;
  /** S-527: the next emptyTrash fails with this why (TRASH_NOT_EMPTIED). */
  failEmptyTrash: string | null = null;
  /** S-655: the package's `data/` store (ref -> value), as data.put / entity.putData wrote it. */
  readonly store = new Map<string, unknown>();
  /** S-655: D27's per-value cap (compact JSON bytes). */
  valueLimitBytes = 1 << 20;
  /** S-655: every entity data entry a write set, in order (the kept log lines GC scans: undo and redo reach them). */
  readonly dataLog: Array<{ ref: string; blobs: string[] }> = [];
  /** resolveIdentity's answer. */
  resolveTo: (keep: boolean) => BridgeResult<unknown> = (keep) => ({
    ok: true,
    data: { success: true, projectId: keep ? String(this.project.id) : 'ffffffff-ffff-4fff-8fff-ffffffffffff', identity: { state: 'ok', copiedFrom: keep ? null : String(this.project.id) } },
  });

  protected override apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    switch (command) {
      case 'scene.setChords':
      case 'scene.setKey':
      case 'scene.setKind': {
        const s = this.scene(String(p.sceneId));
        if (!s) return fail('NOT_FOUND', 'no scene', { kind: 'scene', value: p.sceneId });
        const field = command === 'scene.setChords' ? 'chords' : command === 'scene.setKey' ? 'key' : 'kind';
        const value = p[field];
        if (JSON.stringify(s[field]) === JSON.stringify(value)) return fail('UNCHANGED', 'unchanged');
        s[field] = JSON.parse(JSON.stringify(value)) as unknown;
        return { scope: [`scene:${String(p.sceneId)}:${field}`], result: {} };
      }
      case 'track.setAltGroup': {
        // S-674 part A (core l2-package cfab5d65): both or neither, the id 1-64 bytes of [A-Za-z0-9_-], the order
        // 0..=1023, at most 32 groups a scene; the same pair is no change.
        const at = this.track(String(p.trackId));
        if (!at) return fail('NOT_FOUND', 'no track', { kind: 'track', value: p.trackId });
        const gid = p.altGroupId;
        const ord = p.altOrder;
        if ((gid === null) !== (ord === null)) return fail('INVALID_PARAMS', 'altGroupId and altOrder are both values or both null', { pointer: gid === null ? '/altGroupId' : '/altOrder' });
        if (gid !== null && (typeof gid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(gid))) return fail('INVALID_PARAMS', 'a group id is 1-64 bytes of A-Z, a-z, 0-9, _ and -', { pointer: '/altGroupId' });
        if (ord !== null && (typeof ord !== 'number' || !Number.isInteger(ord) || ord < 0 || ord > 1023)) return fail('INVALID_PARAMS', 'altOrder is outside [0, 1023]', { pointer: '/altOrder' });
        const t = at.track;
        if ((t.altGroupId ?? null) === gid && (t.altOrder ?? null) === ord) return fail('UNCHANGED', 'unchanged');
        if (gid !== null) {
          // the core checks the room first (apply.rs alt_room), then changes the track: a refused write changes nothing
          const ids = new Set((at.scene.tracks as Json[]).filter((x) => x !== t).map((x) => x.altGroupId).filter((x) => typeof x === 'string'));
          ids.add(gid);
          if (ids.size > 32) return fail('MODEL_LIMIT_EXCEEDED', 'more than 32 alternative groups in a scene', { kind: 'altGroups', limit: 32, count: ids.size });
        }
        if (gid === null) {
          delete t.altGroupId;
          delete t.altOrder;
        } else {
          t.altGroupId = gid;
          t.altOrder = ord;
        }
        return { scope: [`track:${String(p.trackId)}`], result: {} };
      }
      case 'meta.patch': {
        const t = p.target as Json;
        // S-674 part A: a core-reserved key (the retired app.altGroup included) is never set by a client
        for (const k of Object.keys((p.set as Json) ?? {})) {
          if (k === 'app.altGroup') return fail('INVALID_PARAMS', `derived (reservedMetaKey: ${k})`, { reason: 'reservedMetaKey', key: k });
        }
        const entity = t.kind === 'project' ? this.project : t.kind === 'scene' ? this.scene(String(t.id)) : this.track(String(t.id))?.track ?? null;
        if (!entity) return fail('NOT_FOUND', 'no entity', { kind: String(t.kind), value: t.id });
        const set = p.set as Json;
        if (JSON.stringify(set).length > this.metaLimitBytes) return fail('MODEL_LIMIT_EXCEEDED', 'meta over its cap', { kind: 'meta', limit: this.metaLimitBytes, count: JSON.stringify(set).length });
        const meta = { ...((entity.meta as Json) ?? {}) };
        const before = JSON.stringify(meta);
        for (const [k, v] of Object.entries(set)) meta[k] = v;
        for (const k of p.remove as string[]) delete meta[k];
        if (JSON.stringify(meta) === before) return fail('UNCHANGED', 'unchanged');
        entity.meta = meta;
        return { scope: [`${String(t.kind)}:${String(t.id ?? this.project.id)}:meta`], result: {} };
      }
      default:
        return super.apply(command, p);
    }
  }

  private targetKey(t: Json): string {
    return t.kind === 'project' ? 'project' : `${String(t.kind)}:${String(t.id)}`;
  }

  private sidePath(pluginId: string, scopeId: string, key: string): string {
    return pluginDataPath(pluginId, scopeId, key);
  }

  private putSide(path: string, value: unknown, ifSha: unknown, del: boolean): BridgeResult<unknown> {
    const have = this.side.get(path);
    // side.rs if_sha: absent = no check; null = the path must not exist; a sha = CAS.
    if (ifSha !== undefined && ifSha !== (have?.sha ?? null)) return fail('SIDE_CONFLICT', 'the side file changed', { sha: have?.sha ?? null });
    if (del) {
      this.side.delete(path);
      this.dirtySides.set(path, '');
      return { ok: true, data: { sha: null, committed: false } };
    }
    // The journal's sha is of its body bytes; a plugin data file's of its bytes (which hold its originals).
    const s = path === 'notes.md' ? sha(String(value)) : sha(`${path}\u0000${JSON.stringify(value)}`);
    this.side.set(path, { sha: s, value });
    this.dirtySides.set(path, s);
    return { ok: true, data: { sha: s, committed: false } };
  }

  async coreAppDataCall(method: CoreAppDataMethod, params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method, params: JSON.parse(JSON.stringify(params)) as Json });
    if (this.failNextAppData && this.failNextAppData.method === method) {
      const f = this.failNextAppData;
      this.failNextAppData = null;
      return fail(f.errorCode, f.error, f.details);
    }
    switch (method) {
      case 'entity.getData': {
        const tt = params.target as Json;
        // data.rs doc_entry: a target the document does not hold is NOT_FOUND {kind} (a targeted existence read).
        if (tt.kind === 'track' && !this.track(String(tt.id))) return fail('NOT_FOUND', 'no track', { kind: 'track', id: tt.id });
        if (tt.kind === 'scene' && !this.scene(String(tt.id))) return fail('NOT_FOUND', 'no scene', { kind: 'scene', id: tt.id });
        const tk = this.targetKey(tt);
        const values: Json = {};
        const refs: Json = {};
        const pending: string[] = [];
        const missing: string[] = [];
        for (const k of params.keys as string[]) {
          const v = this.data.get(`${tk}\u0000${k}`);
          const left = this.missingTimes.get(k) ?? 0;
          refs[k] = v === undefined || this.pendingKeys.has(k) ? null : `data/${sha(JSON.stringify(v))}.json`;
          if (this.pendingKeys.has(k)) pending.push(k);
          if (left > 0 && v !== undefined) {
            this.missingTimes.set(k, left - 1);
            missing.push(k);
            values[k] = null; // data.rs answer_read: the bytes did not fit; the key is listed in `missing`
          } else {
            values[k] = v === undefined ? null : v;
          }
        }
        return { ok: true, data: { values, refs, pending, missing } };
      }
      case 'journal.get': {
        const j = this.side.get('notes.md');
        return { ok: true, data: j ? { body: String(j.value), sha: j.sha } : { body: '', sha: null } };
      }
      case 'journal.put': {
        if (this.readOnly) return fail('READ_ONLY', 'read-only', { why: this.readOnly });
        if (this.beforeJournalPut) {
          const run = this.beforeJournalPut;
          this.beforeJournalPut = null;
          run();
        }
        return this.putSide('notes.md', String(params.body), params.ifSha, false);
      }
      case 'pluginData.get': {
        const values: Json = {};
        for (const k of params.keys as string[]) {
          const f = this.side.get(this.sidePath(String(params.pluginId), String(params.scopeId), k));
          values[k] = f ? { value: f.value, sha: f.sha } : null;
        }
        return { ok: true, data: { values } };
      }
      case 'pluginData.put':
        return this.putSide(this.sidePath(String(params.pluginId), String(params.scopeId), String(params.key)), params.value, params.ifSha, params.delete === true);
      case 'project.resolveIdentity':
        return this.resolveTo(params.keep === true);
      case 'project.emptyTrash':
        return this.emptyTrash(params);
      case 'data.put': {
        const put = this.putValue(params.value, '/value');
        if (!put.ok) return put;
        return { ok: true, data: { ref: put.ref, blobs: put.blobs, ids: [], warnings: [] } };
      }
      case 'data.get': {
        const values: Json = {};
        const missing: string[] = [];
        for (const r of params.refs as string[]) {
          if (this.store.has(r)) values[r] = JSON.parse(JSON.stringify(this.store.get(r))) as unknown;
          else missing.push(r);
        }
        return { ok: true, data: { values, missing } };
      }
      default:
        return fail('METHOD_NOT_FOUND', `the fake does not serve ${method}`);
    }
  }

  /** D27 *The blob*: the cap, the scan for `data/` paths (each must be held), then the content-addressed put. */
  private putValue(value: unknown, pointer: string): { ok: true; ref: string; blobs: string[] } | { ok: false; errorCode: string; error: string; details?: unknown } {
    const bytes = JSON.stringify(value);
    const count = Buffer.byteLength(bytes, 'utf8');
    if (count > this.valueLimitBytes) {
      return { ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'a data value is at most 1 MiB', details: { kind: 'data', limit: this.valueLimitBytes, count } };
    }
    const blobs = new Set<string>();
    const scan = (v: unknown, ptr: string): { ok: false; errorCode: string; error: string; details?: unknown } | null => {
      if (typeof v === 'string') {
        if (/^data\/[0-9a-f]{64}\.json$/.test(v)) {
          if (!this.store.has(v)) return { ok: false, errorCode: 'BLOB_MISSING', error: `the value names ${v}, which this project does not hold`, details: { pointer: ptr, ref: v } };
          blobs.add(v);
        }
        return null;
      }
      const entries: Array<[string, unknown]> = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : typeof v === 'object' && v !== null ? Object.entries(v) : [];
      for (const [k, x] of entries) {
        const bad = scan(x, `${ptr}/${k}`);
        if (bad) return bad;
      }
      return null;
    };
    const bad = scan(value, pointer);
    if (bad) return bad;
    const ref = `data/${sha(bytes)}.json`;
    this.store.set(ref, JSON.parse(bytes) as unknown);
    return { ok: true, ref, blobs: [...blobs].sort() };
  }

  /** Every ref the document's entity data names (entries' `ref` and `blobs`). */
  private documentRefs(): Set<string> {
    const out = new Set<string>();
    const add = (data: unknown): void => {
      if (typeof data !== 'object' || data === null) return;
      for (const e of Object.values(data as Json)) {
        const entry = e as Json;
        if (typeof entry.ref === 'string') out.add(entry.ref);
        for (const b of (entry.blobs as string[] | undefined) ?? []) out.add(b);
      }
    };
    add(this.project.data);
    for (const d of this.project.decks as Array<{ scenes: Json[] }>) {
      for (const s of d.scenes) {
        add(s.data);
        for (const t of (s.tracks as Json[]) ?? []) add(t.data);
      }
    }
    return out;
  }

  /**
   * D27 GC (`data.rs` header, ADR 0006 *GC of data/*): a blob is trashed only when neither the document nor a kept log
   * line names it. `keepLog: false` models a log compacted to nothing (only the document keeps blobs alive).
   * Returns the trashed refs.
   */
  gc(opts: { keepLog?: boolean } = {}): string[] {
    const live = this.documentRefs();
    if (opts.keepLog !== false) {
      for (const l of this.dataLog) {
        live.add(l.ref);
        for (const b of l.blobs) live.add(b);
      }
    }
    const trashed: string[] = [];
    for (const r of [...this.store.keys()]) {
      if (!live.has(r)) {
        this.store.delete(r);
        trashed.push(r);
      }
    }
    return trashed;
  }

  /**
   * `entity.putData {target, key, value | null, undo?}`: the value is held (entity.getData serves it), the entity's
   * `data` map gets the entry `{ref, blobs, ids, undo}`, and `event.intentApplied` names `<kind>:<id>:data`.
   */
  override async coreEntityPutData(params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'entity.putData', params: JSON.parse(JSON.stringify(params)) as Json });
    if (this.readOnly) return fail('READ_ONLY', 'read-only', { why: this.readOnly });
    const t = params.target as Json;
    const entity = t.kind === 'project' ? this.project : t.kind === 'scene' ? this.scene(String(t.id)) : this.track(String(t.id))?.track ?? null;
    if (!entity) return fail('NOT_FOUND', 'no entity', { kind: String(t.kind), value: t.id });
    const key = String(params.key);
    const tk = this.targetKey(t);
    const undo = params.undo !== false;
    const had = this.undoClass.get(`${tk}\u0000${key}`);
    // apply.rs: a write of the other class is refused, deletes included.
    if (had !== undefined && had !== undo) return fail('INVALID_PARAMS', 'the key holds the other undo class', { pointer: '/undo' });
    if (this.holdPutData) await this.holdPutData;
    const data = { ...((entity.data as Json) ?? {}) };
    if (params.value === null) {
      this.data.delete(`${tk}\u0000${key}`);
      this.undoClass.delete(`${tk}\u0000${key}`);
      delete data[key];
    } else {
      const put = this.putValue(params.value, '/value');
      if (!put.ok) return put;
      this.data.set(`${tk}\u0000${key}`, JSON.parse(JSON.stringify(params.value)) as unknown);
      data[key] = { ref: put.ref, blobs: put.blobs, ids: [], undo };
      this.dataLog.push({ ref: put.ref, blobs: put.blobs });
      this.undoClass.set(`${tk}\u0000${key}`, undo);
    }
    entity.data = data;
    this.seq++;
    const scope = [`${String(t.kind)}:${String(t.id ?? this.project.id)}:data`];
    this.publish('intentApplied', { seq: this.seq, actor: String(params.actor ?? 'app'), command: 'entity.setData', scope });
    const entry = (entity.data as Json)[key] as Json | undefined;
    return { ok: true, data: { seq: this.seq, ref: entry ? entry.ref : null, scope } };
  }

  /** `control.rs` `project_empty_trash` + `trash_emptied`, in order. */
  private emptyTrash(params: Json): BridgeResult<unknown> {
    const keys = Object.keys(params);
    if (keys.length !== 1 || params.confirm !== true) {
      return fail('INVALID_PARAMS', 'confirm: true is required: emptying the trash deletes set-aside work for good');
    }
    if (this.switchWaiting) return fail('ENGINE_BUSY', 'The project is closing; retry', { retryable: true, why: 'closing' });
    if (this.noProject) return fail('NO_PROJECT', 'No project is open');
    if (this.readOnly) return fail('READ_ONLY', `The project is read-only: ${this.readOnly}`, { why: this.readOnly });
    if (this.failEmptyTrash) {
      const why = this.failEmptyTrash;
      this.failEmptyTrash = null;
      return fail('TRASH_NOT_EMPTIED', `The trash could not be emptied: ${why}`, { why });
    }
    let files = this.trash.size;
    let bytes = [...this.trash.values()].reduce((a, b) => a + b, 0);
    this.trash.clear();
    if (this.trashDir) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('fs') as typeof import('fs');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path = require('path') as typeof import('path');
      let names: string[] = [];
      try {
        names = fs.readdirSync(this.trashDir);
      } catch {
        names = [];
      }
      if (files === 0) {
        for (const n of names) {
          const st = fs.lstatSync(path.join(this.trashDir, n));
          if (st.isFile()) {
            files += 1;
            bytes += st.size;
          }
        }
      }
      for (const n of names) fs.rmSync(path.join(this.trashDir, n), { force: true });
    }
    return { ok: true, data: { success: true, files, bytes } };
  }

  /** Another writer's journal edit (no app call recorded). */
  externalJournalWrite(body: string): void {
    this.putSide('notes.md', body, undefined, false);
  }

  /** The core's commit: projectCommitted, then one sideFileChanged per path written since the last commit. */
  commit(opts: { fail?: boolean } = {}): void {
    this.generation++;
    // A failed write publishes no projectCommitted (side.rs `sides_failed` fires at the writer's first failure).
    if (!opts.fail) this.publish('projectCommitted', { generation: this.generation, lastSeq: this.seq });
    for (const [path, s] of this.dirtySides) {
      this.publish(
        'sideFileChanged',
        opts.fail ? { path, sha: s || null, committed: false, failed: true } : { path, sha: s || null, committed: true, generation: this.generation }
      );
    }
    this.dirtySides.clear();
  }

  /** Every published event also reaches `extra` (the app-data tracker, as the session forwards them). */
  forwardEventsTo(extra: (name: string, params: Json) => void): void {
    const prev = this.publish.bind(this);
    this.publish = (name: string, params: Json): void => {
      prev(name, params);
      extra(name, params);
    };
  }
}

/** Open the S6 fake as the current core project: the S3 store holds it; intents and app-data calls reach it. */
export function installFakeCoreS6(fake: FakeCoreS6 = new FakeCoreS6(), state: Partial<CoreProjectState> = {}): FakeCoreS6 {
  installFakeCore(fake, state);
  _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => fake));
  return fake;
}

export function uninstallFakeCoreS6(): void {
  uninstallFakeCore();
  _setCoreAppDataClientForTests(null);
}
