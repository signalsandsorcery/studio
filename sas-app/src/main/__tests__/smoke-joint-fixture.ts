/** Mock tool/core model only. Drives real release request choreography and admission;
 * deliberately does NOT prove production tool semantics or native persistence. */
import * as fs from 'fs';
import { createHash, createHmac } from 'crypto';
import { Socket } from 'net';
import { response, type Request, type Response } from 'express';
import { smokeApiBoundary, type SmokeApiIntegration } from '../packaged-smoke-api';
import type { SmokeContract } from '../packaged-smoke-contract';
import type { SyntheticAdmission } from '../services/packaged-smoke-admission';

interface ModelDocument { path: string; sceneIds: string[]; notes: string; context: Record<string, unknown> }
export class SmokeJointModel {
  current: ModelDocument | null = null;
  readonly documents = new Map<string, ModelDocument>();
  readonly actions: string[] = [];
  readonly rpc: string[] = [];
  admission!: Pick<SyntheticAdmission, 'assertRpc'>;
  constructor(readonly contract: SmokeContract) {}
  private send(method: string, params: Record<string, unknown> = {}): void {
    this.admission.assertRpc(method, params); this.rpc.push(method);
  }
  execute(action: string, p: Record<string, unknown>): Record<string, unknown> {
    this.actions.push(action);
    if (action === 'create_project') {
      const file = `${this.contract.paths.projects}/${String(p.name)}.sasproject`;
      this.send('project.new', { name: p.name, path: file });
      fs.mkdirSync(file, { mode: 0o700 });
      this.current = { path: file, sceneIds: [], notes: '', context: {} };
      this.documents.set(file, this.current);
      return { projectId: `core:${file}`, path: file };
    }
    if (action === 'project_open' || action === 'project_switch') {
      const file = action === 'project_open' ? String(p.path) : String(p.projectId).slice(5);
      this.send('project.open', { path: file });
      this.current = this.documents.get(file) ?? null;
      if (!this.current) throw new Error('Unknown mock document');
      return { projectId: `core:${file}`, projectPath: file, kind: 'core' };
    }
    const doc = this.current;
    if (!doc) throw new Error('No mock document');
    switch (action) {
      case 'scene_create': {
        const id = '11111111-1111-1111-1111-111111111111';
        this.send('intent.submit', { command: 'scene.insert', params: { deckId: 'loop-a', index: 0, clips: [], scene: { id, name: p.name, lengthBars: p.barLength, tracks: [], buses: [] } } });
        doc.sceneIds.push(id); return { sceneId: id };
      }
      case 'scene_activate': this.send('scene.activate', { sceneId: p.sceneId }); return {};
      case 'set_musical_context':
        this.send('intent.submit', { command: 'project.setTempo', params: { bpm: p.bpm } });
        doc.context = { bpm: p.bpm, bpmStale: false, key: p.key, chordProgression: p.chords, genre: p.genre }; return {};
      case 'sas_project_notes_write': this.send('journal.put', { body: p.body }); doc.notes = String(p.body); return {};
      case 'sas_project_notes_read': this.send('journal.get'); return { body: doc.notes };
      case 'scene_get_all': this.send('project.snapshot'); return { scenes: doc.sceneIds.map(id => ({ id, name: 'Synthetic Verse' })) }; // real scene_get_all field (S-871 P12)
      case 'get_musical_context': this.send('project.snapshot'); return doc.context;
      case 'project_close': this.send('project.save'); this.send('project.close'); this.current = null; return { closed: true, unsaved: false };
      default: throw new Error('Unimplemented mock tool');
    }
  }
}

/** In-memory HTTP boundary: an unconnected Socket, no listen/connect/request calls. */
export function jointTransport(integration: SmokeApiIntegration, model: SmokeJointModel): {
  socket: Socket; authenticate(): void; call(action: string, params: Record<string, unknown>): Promise<unknown>;
  tamper: { mac: boolean }; boundary: ReturnType<typeof smokeApiBoundary>;
} {
  const socket = new Socket();
  const boundary = smokeApiBoundary(integration);
  const c = model.contract;
  let sequence = 0;
  const tamper = { mac: false };
  const mac = (value: string): string => createHmac('sha256', Buffer.from(c.auth.key, 'hex')).update(value).digest('hex');
  function request(route: string, body: unknown, headers: Record<string, string>, next: () => void): unknown {
    const req = { method: 'POST', path: route, socket, headers, body } as Request;
    let returned: unknown;
    const res: Response = Object.create(response);
    res.status = (): Response => res;
    res.json = (value: unknown): Response => { returned = value; return res; };
    boundary.verify(req, res, Buffer.from(JSON.stringify(body)));
    boundary.handle(req, res, next);
    return returned;
  }
  return {
    socket, tamper, boundary,
    authenticate(): void {
      const challenge = 'c'.repeat(64);
      const result = request('/api/v1/release-smoke/auth', { nonce: c.nonce, challenge }, {}, () => { throw new Error('Auth dispatched'); });
      expect(result).toEqual({ mac: mac(`sas-smoke-v1\n${c.nonce}\n${challenge}\n${process.pid}\n1235\n21870`) });
    },
    async call(action, params): Promise<unknown> {
      const body = { action, params };
      const raw = Buffer.from(JSON.stringify(body));
      const seq = String(++sequence);
      const headers = { 'x-sas-smoke-seq': seq, 'x-sas-smoke-mac': tamper.mac ? '0'.repeat(64) : mac(`request\n${c.nonce}\n${seq}\n${createHash('sha256').update(raw).digest('hex')}`) };
      let result: unknown;
      request('/api/v1/execute', body, headers, () => {
        result = { success: true, changes: model.execute(action, params) };
        integration.observeToolResult(action, result);
      });
      if (!result) throw new Error('Boundary refused dispatch');
      return result;
    },
  };
}
