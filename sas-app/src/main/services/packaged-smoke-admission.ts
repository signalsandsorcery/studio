/** Deliberately bounded synthetic release proof. No plugin, hardware, export or arbitrary file operations. */
import * as fs from 'fs';
import * as path from 'path';
import type { SmokeContract } from '../packaged-smoke-contract';

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function requireThat(ok: unknown): asserts ok { if (!ok) throw new Error('PACKAGED_SMOKE_ADMISSION_REFUSED'); }
function keys(value: Record<string, unknown>, allowed: readonly string[]): void { requireThat(Object.keys(value).every(key => allowed.includes(key))); }
function empty(value: Record<string, unknown>): void { keys(value, []); }
export interface SyntheticDocumentIdentity { path: string; sceneIds: readonly string[] }
export interface SyntheticAdmission {
  assertToolRequest(body: unknown): void;
  observeToolResult(action: string, result: unknown): void;
  assertRpc(method: string, params: Record<string, unknown>): void;
}
export function syntheticSmokeAdmission(c: SmokeContract, current: () => SyntheticDocumentIdentity | null): SyntheticAdmission {
  const prefix = `Release-${c.nonce.slice(0, 12)}`;
  const names = new Set([prefix, `${prefix}-other`]);
  const packages = new Set<string>();
  const jobs = new Set<string>();
  const packagePath = (value: unknown, create = false): string => {
    requireThat(typeof value === 'string' && path.dirname(value) === c.paths.projects && path.normalize(value) === value && value.endsWith('.sasproject'));
    const parent = fs.lstatSync(c.paths.projects);
    requireThat(parent.isDirectory() && !parent.isSymbolicLink() && parent.uid === c.claim.uid && (parent.mode & 0o777) === 0o700 && fs.realpathSync(c.paths.projects) === c.paths.projects);
    if (create) {
      requireThat([...names].some(name => path.basename(value).startsWith(name)) && !fs.existsSync(value));
    } else {
      requireThat(packages.has(value));
      const st = fs.lstatSync(value);
      requireThat(st.isDirectory() && !st.isSymbolicLink() && st.uid === c.claim.uid && fs.realpathSync(value) === value);
    }
    return value;
  };
  const document = (): SyntheticDocumentIdentity => {
    const doc = current(); requireThat(doc); packagePath(doc.path); return doc;
  };
  const scene = (id: unknown): void => { requireThat(typeof id === 'string' && document().sceneIds.includes(id)); };
  const bounded = (value: unknown): void => {
    const text = JSON.stringify(value);
    requireThat(typeof text === 'string' && Buffer.byteLength(text) <= 65536);
  };
  const emptyScene = (s: unknown): void => {
    requireThat(record(s)); keys(s, ['id', 'name', 'lengthBars', 'meter', 'levelDb', 'muted', 'buses', 'tracks', 'key', 'chords']);
    requireThat(typeof s.id === 'string' && /^[a-f0-9-]{36}$/.test(s.id) && ['Scene 1', 'Synthetic Verse'].includes(String(s.name)) && s.lengthBars === 4);
    requireThat(Array.isArray(s.tracks) && s.tracks.length === 0 && Array.isArray(s.buses) && s.buses.length === 0);
  };
  const command = (name: unknown, p: unknown): void => {
    requireThat(typeof name === 'string' && record(p)); bounded(p); document();
    switch (name) {
      case 'scene.insert': {
        keys(p, ['deckId', 'index', 'clips', 'scene']);
        requireThat(p.deckId === 'loop-a' && Number.isSafeInteger(p.index) && Array.isArray(p.clips) && p.clips.length === 0);
        emptyScene(p.scene); return;
      }
      case 'project.setTempo': keys(p, ['bpm']); requireThat(p.bpm === 96); return;
      case 'scene.setKey': keys(p, ['sceneId', 'key']); scene(p.sceneId); requireThat(record(p.key) && p.key.tonic === 'A' && p.key.mode === 'minor'); return;
      case 'scene.setChords': keys(p, ['sceneId', 'chords']); scene(p.sceneId); requireThat(record(p.chords)); keys(p.chords, ['locked', 'seed', 'segments']); return;
      case 'meta.patch':
        keys(p, ['target', 'set', 'remove']); requireThat(record(p.target) && p.target.kind === 'scene'); scene(p.target.id);
        requireThat(record(p.set) && Object.keys(p.set).length === 1 && p.set['app.genre'] === 'house' && Array.isArray(p.remove) && p.remove.length === 0); return;
      default: throw new Error('PACKAGED_SMOKE_ADMISSION_REFUSED');
    }
  };
  const admit: SyntheticAdmission = {
    assertToolRequest(body): void {
      requireThat(record(body) && typeof body.action === 'string'); keys(body, ['action', 'params']);
      const p = body.params ?? {}; requireThat(record(p)); bounded(p);
      switch (body.action) {
        case 'create_project': keys(p, ['name']); requireThat(typeof p.name === 'string' && names.has(p.name)); return;
        case 'wait_for_job': keys(p, ['jobId', 'timeoutSeconds']); requireThat(typeof p.jobId === 'string' && jobs.has(p.jobId) && typeof p.timeoutSeconds === 'number' && p.timeoutSeconds >= 1 && p.timeoutSeconds <= 10); return;
        case 'project_open': keys(p, ['path']); packagePath(p.path); return;
        case 'project_switch': keys(p, ['projectId']); requireThat(typeof p.projectId === 'string' && p.projectId.startsWith('core:')); packagePath(p.projectId.slice(5)); return;
        case 'scene_create': keys(p, ['name', 'barLength']); document(); requireThat(p.name === 'Synthetic Verse' && p.barLength === 4); return;
        case 'scene_activate': keys(p, ['sceneId']); scene(p.sceneId); return;
        case 'set_musical_context': keys(p, ['bpm', 'key', 'chords', 'genre']); document(); requireThat(p.bpm === 96 && p.key === 'A minor' && p.chords === 'Am - F - C - G' && p.genre === 'house'); return;
        case 'sas_project_notes_write': keys(p, ['body', 'mode']); document(); requireThat(p.body === `${prefix}: persisted synthetic app proof` && p.mode === 'replace'); return;
        case 'scene_get_all': case 'get_musical_context': case 'sas_project_notes_read': case 'project_close': empty(p); document(); return;
        default: throw new Error('PACKAGED_SMOKE_ADMISSION_REFUSED');
      }
    },
    observeToolResult(_action, result): void {
      if (!record(result) || result.success !== true || !record(result.changes)) return;
      const id = result.changes.jobId;
      if (typeof id === 'string' && id.length <= 128) jobs.add(id);
    },
    assertRpc(method, p): void {
      bounded(p);
      if (['system.ping', 'system.version', 'system.methods', 'transport.stop'].includes(method)) { empty(p); return; }
      if (method === 'project.new') {
        keys(p, ['name', 'path', 'scene']); requireThat(typeof p.name === 'string' && names.has(p.name) && packages.size < 2);
        if (p.scene !== undefined) emptyScene(p.scene);
        packages.add(packagePath(p.path, true)); return;
      }
      if (method === 'project.open') { keys(p, ['path']); packagePath(p.path); return; }
      if (method === 'project.snapshot') { empty(p); return; }
      document();
      if (['project.save', 'project.close', 'journal.get', 'actions.info'].includes(method)) { empty(p); return; }
      if (method === 'scene.activate') { keys(p, ['sceneId']); scene(p.sceneId); return; }
      if (method === 'journal.put') { keys(p, ['body', 'actor', 'ifSha']); requireThat(p.body === `${prefix}: persisted synthetic app proof`); return; }
      if (method === 'intent.submit') {
        keys(p, ['command', 'params', 'actor', 'group', 'baseSeq', 'batchId', 'firstBaseSeq', 'firstBaseEpoch']);
        if (p.command === 'intent.batch') {
          requireThat(record(p.params)); keys(p.params, ['intents']); requireThat(Array.isArray(p.params.intents) && p.params.intents.length <= 8);
          for (const intent of p.params.intents) { requireThat(record(intent)); keys(intent, ['command', 'params']); command(intent.command, intent.params); }
        } else command(p.command, p.params);
        return;
      }
      // Project-contained app metadata and action logs only; no pluginData methods.
      if (method === 'entity.getData') {
        keys(p, ['target', 'keys']); requireThat(record(p.target));
        if (p.target.kind === 'scene') scene(p.target.id); else requireThat(p.target.kind === 'project');
        requireThat(Array.isArray(p.keys) && p.keys.length <= 32 && p.keys.every(k => typeof k === 'string' && k.startsWith('app.'))); return;
      }
      if (method === 'data.get') { keys(p, ['refs']); requireThat(Array.isArray(p.refs) && p.refs.length <= 32 && p.refs.every(ref => typeof ref === 'string' && /^data\/[a-f0-9]{64}\.json$/.test(ref))); return; }
      if (method === 'actions.get') { keys(p, ['fromSeq', 'limit']); return; }
      if (method === 'actions.append') { keys(p, ['entries', 'actor']); requireThat(Array.isArray(p.entries) && p.entries.length <= 64); return; }
      throw new Error('PACKAGED_SMOKE_ADMISSION_REFUSED');
    },
  };
  return admit;
}
