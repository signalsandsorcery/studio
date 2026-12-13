/**
 * S-550 E1: SYNTHETIC v1 projects for the first end-to-end converter run (D-456 "Synthetic only (Recommended)": no copy
 * of any real project, ever; D-452: nothing here reads or writes v1 data). Each project is built from one spec into
 *   - a v1 userData: the music DB on the frozen v1 schema (applyV1Schema: fa61ac5c's migrations; WAL mode), rows shaped as v1 writes them;
 *   - the project's `.sasproj`: legacy-engine-shaped Edit XML (TRACK / FOLDERTRACK / PLUGIN / SOUND / MIDICLIP), which the
 *     core's one Edit reader (sas-convert edit-json, B0) reads in the real E1 run;
 *   - the SAME Edit's edit-json/1 meaning, emitted from the spec (never parsed: one parser, R2-S5), for the stage-A-only
 *     dry run while the copy tool is not staged, and as the expected value the real B0's output is compared with;
 *   - synthetic media (WAV) outside the userData, as an album's samples live outside it.
 * Every stage A path is exercised (see PROJECTS). Lab code: under scripts/, never shipped (package.json build.files).
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { writeGuardedCopy } from './lab-guard';
import { applyV1Schema } from '../../src/main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

/** A tiny 16-bit mono 48 kHz WAV (a ramp). */
export function wav(frames: number, seed = 1): Buffer {
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) data.writeInt16LE(((i * 97 + seed * 31) % 2000) - 1000, i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(48000, 24);
  h.writeUInt32LE(96000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A stable synthetic uuid from a label (so fixtures are deterministic). */
export function uid(label: string): string {
  const h = createHash('sha256').update(`e1/${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface PluginSpec {
  attrs: Record<string, string>;
  /** The state attribute's text (MemoryBlock text), or none. */
  state?: string;
  /** SOUND children of a sampler (attrs). */
  sounds?: Array<Record<string, string>>;
  /** AUTOMATIONCURVE count (empty curves: their presence is what stage A counts). */
  curves?: number;
}

export interface TrackSpec {
  /** The DB row (omit for an Edit-only orphan TRACK). */
  row?: {
    table: 'tracks' | 'audio_tracks' | 'sample_tracks';
    scene: string;
    name: string;
    role?: string;
    status?: string;
    instrument?: string | null;
    preset?: string | null;
    plugin?: string | null;
    muted?: boolean;
    soloed?: boolean;
    file?: string;
  };
  /** The Edit TRACK (omit for a DB-only row). `stamp: false` leaves sasTrackId out (an unstamped legacy row). */
  edit?: { name?: string; stamp?: boolean; plugins: PluginSpec[] };
  freeze?: { snapshot?: unknown; chainState?: unknown };
  fxBlob?: unknown;
}

export interface ProjectSpec {
  key: string;
  name: string;
  tempo: number;
  scenes: string[];
  tracks: TrackSpec[];
  buses?: Array<{ plugin: string; scene: string; blob: unknown; folder?: PluginSpec[] }>;
  arrangement?: boolean;
  notes?: string;
}

export const SAMPLES: Record<string, number> = { 'kick.wav': 2400, 'snare.wav': 2000, 'hat.wav': 800, 'loop.wav': 4800, 'vox.mp3': 0, 'empty.wav': 0 };

const vst3 = (name: string, uniqueId: string, extra: Record<string, string> = {}): Record<string, string> => ({
  type: 'vst',
  name,
  filename: `/Library/Audio/Plug-Ins/VST3/${name}.vst3`,
  uniqueId,
  uid: '0',
  manufacturer: 'Synthetic Audio',
  enabled: '1',
  ...extra,
});
const b64 = (s: string): string => Buffer.from(s).toString('base64');

/** The three synthetic projects (names are synthetic; nothing is modelled on a real song). */
export function projects(mediaDir: string): ProjectSpec[] {
  const m = (n: string): string => path.join(mediaDir, n);
  return [
    {
      key: 'beat',
      name: 'Synthetic Beat',
      tempo: 124,
      scenes: ['Intro', 'Drop'],
      notes: 'E1 synthetic notes.\n',
      arrangement: true,
      tracks: [
        {
          row: { table: 'tracks', scene: 'Intro', name: 'Lead', role: 'leads', instrument: 'VST3-Lead Synth-x-1', plugin: 'sas-synth-plugin', soloed: true },
          edit: {
            plugins: [
              { attrs: vst3('Lead Synth', '1a2b3c4d', { id: '1001' }), state: '5.LEADSTATE' },
              { attrs: { type: 'level' } },
              { attrs: vst3('Tape Glue', '2b3c4d5e', { id: '1002', dry: '0.2', wet: '0.8' }), state: '5.TAPE', curves: 1 },
              { attrs: { type: 'reverb', roomSize: '0.6', wet: '0.4', enabled: '1' } },
              { attrs: { type: 'volume' }, curves: 1 },
            ],
          },
          fxBlob: { version: 1, fx: [
            { pluginId: '1002', identifier: 'VST3-Tape Glue-aaaa-2b3c4d5e', name: 'Tape Glue', enabled: true, rawState: b64('tape'), host: { dry: 0.2, wet: 0.8 } },
            { pluginId: '9999', identifier: 'VST3-Space Echo-bbbb-3c4d5e6f', name: 'Space Echo', enabled: true, rawState: b64('echo'), host: { dry: 0, wet: 1 } },
          ] },
        },
        {
          row: { table: 'tracks', scene: 'Intro', name: 'Drums', role: 'drums', instrument: 'sas.drum-sampler', plugin: 'sas-drum-plugin' },
          edit: {
            plugins: [
              {
                attrs: { type: 'sampler', enabled: '1' },
                sounds: [
                  { name: 'Kick', source: m('kick.wav'), keyNote: '36', minNote: '36', maxNote: '36', openEnded: '1', gainDb: '0.0', pan: '0.0', startTime: '0.0', length: '0.0' },
                  { name: 'Snare', source: m('snare.wav'), keyNote: '38', minNote: '38', maxNote: '38' },
                  { name: 'Hat Loud', source: m('hat.wav'), keyNote: '42', minNote: '42', maxNote: '42', gainDb: '-6.0' },
                ],
              },
              { attrs: { type: 'compressor', threshold: '0.4', ratio: '0.75', sidechainTrigger: '0', enabled: '1' } },
              { attrs: { type: 'volume' } },
            ],
          },
        },
        {
          row: { table: 'tracks', scene: 'Drop', name: 'Pad', role: 'pads', instrument: null, preset: JSON.stringify({ pluginState: b64('surge-pad'), stateType: 'valuetree', version: 1 }) },
          edit: { plugins: [{ attrs: vst3('Surge XT', '190e4fbd', { filename: '/Library/Audio/Plug-Ins/VST3/Surge XT.vst3', name: 'Surge XT', id: '2001', enabled: '0' }), state: '5.EDITPAD' }, { attrs: { type: 'chorus', enabled: '0' } }] },
          freeze: {
            snapshot: { version: 1, capturedAt: 'x', origin: 'freeze', mix: null, mixIntent: null, chain: [
              { index: 0, pluginId: '2001', name: 'Surge XT', type: 'vst3', identifier: 'VST3-Surge XT-4e479fad-190e4fbd', enabled: true, utility: false, stateFormat: 'raw', state: b64('frozen-surge'), host: { dry: 0.1, wet: 0.9 } },
              { index: 1, pluginId: '2002', name: 'Chorus', type: 'chorus', enabled: true, utility: false, stateFormat: 'valuetree', state: b64('<PLUGIN type="chorus"/>') },
            ] },
          },
        },
        { row: { table: 'tracks', scene: 'Drop', name: 'Unstamped Keys', role: 'keys', instrument: 'VST3-Keys-x-2' }, edit: { stamp: false, plugins: [{ attrs: vst3('Keys', '4d5e6f70', { id: '3001' }), state: '5.KEYS' }] } },
        { row: { table: 'audio_tracks', scene: 'Drop', name: 'Loop', file: m('loop.wav') }, edit: { plugins: [{ attrs: { type: 'delay', length: '375', feedback: '-12', mix: '0.25', enabled: '1' } }, { attrs: { type: 'volume' } }] } },
        { row: { table: 'sample_tracks', scene: 'Intro', name: 'Vox Chop', file: m('vox.mp3') } },
      ],
      buses: [
        {
          plugin: '@signalsandsorcery/drum-generator',
          scene: 'Intro',
          blob: { volume: -2, muted: false, soloed: false, fx: [
            { pluginId: '5001', name: 'Bus Crush', enabled: true, rawState: b64('crush'), host: { dry: 0.3, wet: 0.7 } },
            { pluginId: '5009', name: 'Blob Only Verb', enabled: true, rawState: b64('verb') },
          ] },
          folder: [
            { attrs: vst3('Bus Crush', '6f708192', { id: '5001' }), state: '5.CRUSHEDIT' },
            { attrs: { type: '4bandEq', loGain: '3', enabled: '1' } },
            { attrs: { type: 'sasDucker', enabled: '1' } },
          ],
        },
      ],
    },
    {
      key: 'frozen',
      name: 'Synthetic Frozen',
      tempo: 96,
      scenes: ['A'],
      tracks: [
        {
          row: { table: 'tracks', scene: 'A', name: 'Old Drums', role: 'drums', instrument: 'sas.drum-sampler' },
          edit: {
            plugins: [
              { attrs: { type: 'sampler', enabled: '0' }, sounds: [
                { name: 'Low', source: m('kick.wav'), keyNote: '36', minNote: '36', maxNote: '40' },
                { name: 'Overlap', source: m('snare.wav'), keyNote: '38', minNote: '38', maxNote: '38' },
                { name: 'Backwards', source: m('hat.wav'), keyNote: '50', minNote: '60', maxNote: '50' },
                { name: 'Gone', source: m('missing.wav'), keyNote: '70', minNote: '70', maxNote: '70' },
              ] },
              { attrs: { type: 'phaser', enabled: '0' } },
              { attrs: { type: 'pitchShifter', enabled: '0' } },
            ],
          },
          freeze: { chainState: { version: 1, components: {}, chain: [{ index: 0, pluginId: 's', name: 'Sampler', enabled: true }, { index: 1, pluginId: 'p', name: 'Phaser', enabled: true }] } },
        },
        { row: { table: 'tracks', scene: 'A', name: 'Diva Stale', role: 'leads', instrument: 'VST3-Diva-x-3', preset: 'not base64 at all!' }, edit: { plugins: [{ attrs: { type: 'sampler', enabled: '1' } }, { attrs: { type: 'vst', name: 'AU Delay', filename: 'AudioUnit:Effects/aufx,dely,appl', uniqueId: '0', uid: '0', manufacturer: 'Apple', enabled: '1' } }, { attrs: { type: 'vst', name: 'Old Bundle', filename: '/Library/Audio/Plug-Ins/Components/Old Bundle.component', uniqueId: '0', uid: '0', manufacturer: 'Old Co', enabled: '1' } }] } }, // S-569 AU9: the AU by identifier is carried; an AU named by its bundle path stays a D-454 drop
        { row: { table: 'tracks', scene: 'A', name: 'Bare Preset', role: 'basses', instrument: null, preset: b64('bare-legacy-valuetree') } },
      ],
    },
    {
      key: 'edge',
      name: 'Synthetic Edge',
      tempo: 140,
      scenes: ['Only'],
      tracks: [
        { row: { table: 'tracks', scene: 'Only', name: 'Deleted', status: 'deleted' } },
        { row: { table: 'audio_tracks', scene: 'Only', name: 'Missing Audio', file: m('nowhere.wav') } },
        { edit: { name: 'Orphan Lead', stamp: false, plugins: [{ attrs: vst3('Orphan Synth', '8192a3b4'), state: '5.ORPHAN' }] } },
        { row: { table: 'tracks', scene: 'Only', name: 'Plain', role: 'basses', instrument: null, preset: JSON.stringify({ synth: { category: 'lead', name: 'Old choice' }, eq: null }) } },
      ],
    },
  ];
}

const xmlEsc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
const attrsXml = (a: Record<string, string>): string => Object.entries(a).map(([k, v]) => ` ${k}="${xmlEsc(v)}"`).join('');

function pluginXml(p: PluginSpec): string {
  const state = p.state !== undefined ? ` state="${xmlEsc(p.state)}"` : '';
  const kids = [
    ...(p.sounds ?? []).map((s) => `<SOUND${attrsXml(s)}/>`),
    ...Array.from({ length: p.curves ?? 0 }, (_v, i) => `<AUTOMATIONCURVE paramID="p${i}"><POINT t="0.0" v="0.5" c="0.0"/></AUTOMATIONCURVE>`),
  ];
  return kids.length > 0 ? `<PLUGIN${attrsXml(p.attrs)}${state}>${kids.join('')}</PLUGIN>` : `<PLUGIN${attrsXml(p.attrs)}${state}/>`;
}

/** The project's Edit XML (legacy-engine-shaped; what v1 writes into <uuid>.sasproj). */
export function editXml(spec: ProjectSpec, ids: Map<TrackSpec, string>): string {
  const tracks = spec.tracks.filter((t) => t.edit).map((t, i) => {
    const e = t.edit as NonNullable<TrackSpec['edit']>;
    const a: Record<string, string> = { name: e.name ?? t.row?.name ?? 'Track', id: String(100 + i) };
    if (e.stamp !== false && t.row) a.sasTrackId = ids.get(t) as string;
    return `  <TRACK${attrsXml(a)}>${e.plugins.map(pluginXml).join('')}</TRACK>`;
  });
  const buses = (spec.buses ?? []).map((b, i) => `  <FOLDERTRACK${attrsXml({ name: `${b.plugin} bus`, id: String(900 + i), sasPanelBusId: `bus:${b.plugin}:${uid(`${spec.key}/scene/${b.scene}`)}`, sasPanelGeneratorType: b.plugin })}>${(b.folder ?? []).map(pluginXml).join('')}</FOLDERTRACK>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<EDIT appVersion="Synthetic E1" projectID="0/0">\n  <TRANSPORT position="0.0"/>\n  <TEMPOSEQUENCE><TEMPO startBeat="0.0" bpm="${spec.tempo}"/><TIMESIG numerator="4" denominator="4" startBeat="0.0"/></TEMPOSEQUENCE>\n${[...tracks, ...buses].join('\n')}\n</EDIT>\n`;
}

/** The same Edit's edit-json/1 (emitted from the spec, never parsed: the stage-A-only stand-in for B0's output). */
export function editJson(spec: ProjectSpec, ids: Map<TrackSpec, string>, xml: string): Record<string, unknown> {
  const plugin = (p: PluginSpec, position: number): Record<string, unknown> => ({
    position,
    attrs: { ...p.attrs },
    state: p.state !== undefined ? { text: p.state } : null,
    curves: Array.from({ length: p.curves ?? 0 }, (_v, i) => ({ attrs: { paramID: `p${i}` }, points: [{ attrs: { t: '0.0', v: '0.5', c: '0.0' } }] })),
    other: (p.sounds ?? []).map((s) => ({ name: 'SOUND', attrs: { ...s } })),
  });
  const out: Array<Record<string, unknown>> = [];
  spec.tracks.filter((t) => t.edit).forEach((t, i) => {
    const e = t.edit as NonNullable<TrackSpec['edit']>;
    const attrs: Record<string, string> = { name: e.name ?? t.row?.name ?? 'Track', id: String(100 + i) };
    if (e.stamp !== false && t.row) attrs.sasTrackId = ids.get(t) as string;
    out.push({ index: out.length, parent: null, element: 'TRACK', attrs, plugins: e.plugins.map(plugin), midiClips: [], audioClips: [], other: [] });
  });
  (spec.buses ?? []).forEach((b, i) => {
    out.push({
      index: out.length,
      parent: null,
      element: 'FOLDERTRACK',
      attrs: { name: `${b.plugin} bus`, id: String(900 + i), sasPanelBusId: `bus:${b.plugin}:${uid(`${spec.key}/scene/${b.scene}`)}`, sasPanelGeneratorType: b.plugin },
      plugins: (b.folder ?? []).map(plugin),
      midiClips: [],
      audioClips: [],
      other: [],
    });
  });
  return {
    schema: 'edit-json/1',
    source: { sha256: createHash('sha256').update(xml).digest('hex'), bytes: Buffer.byteLength(xml) },
    edit: { attrs: { appVersion: 'Synthetic E1', projectID: '0/0' } },
    transport: { position: '0.0' },
    tempos: [{ attrs: { startBeat: '0.0', bpm: String(spec.tempo) } }],
    timeSigs: [{ attrs: { numerator: '4', denominator: '4', startBeat: '0.0' } }],
    masterPlugins: [],
    tracks: out,
  };
}

export interface BuiltFixture {
  root: string;
  userData: string;
  dbPath: string;
  mediaDir: string;
  /** The fixture's own v1 connection (held open, as v1's is: the snapshot's guard needs it). */
  db: Database.Database;
  projects: Array<{ spec: ProjectSpec; projectId: string; sasproj: string; editJson: Record<string, unknown> }>;
}

/** Build every synthetic project into one v1 userData under `root` (a fresh lab folder). */
export async function buildFixture(root: string): Promise<BuiltFixture> {
  const userData = path.join(root, 'userData');
  const mediaDir = path.join(root, 'media');
  fs.mkdirSync(path.join(userData, 'projects'), { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  Object.entries(SAMPLES).forEach(([n, frames], i) => fs.writeFileSync(path.join(mediaDir, n), n.endsWith('.mp3') ? Buffer.from('ID3 synthetic, not decodable') : frames > 0 ? wav(frames, i + 1) : ''));
  const dbPath = path.join(userData, 'sas-music-engine.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  applyV1Schema(db); // the frozen v1 schema: fa61ac5c's migrations, pinned equal by v1-schema.pin.test.ts
  const out: BuiltFixture['projects'] = [];
  for (const spec of projects(mediaDir)) {
    const projectUuid = uid(`${spec.key}/project`);
    const projectId = `tracktion-${projectUuid}`;
    const sasproj = path.join(userData, 'projects', `${projectUuid}.sasproj`);
    const ids = new Map<TrackSpec, string>();
    spec.tracks.forEach((t, i) => ids.set(t, uid(`${spec.key}/track/${i}`)));
    db.transaction((): void => {
      db.prepare(`INSERT INTO projects (id, name, tempo, time_signature_num, time_signature_den, project_path, bound_project_path, document_id) VALUES (?, ?, ?, 4, 4, ?, ?, ?)`).run(projectId, spec.name, spec.tempo, sasproj, sasproj, `doc-${spec.key}`);
      spec.scenes.forEach((s, i) => db.prepare(`INSERT INTO loop_sections (id, project_id, name, position, length_bars) VALUES (?, ?, ?, ?, 8)`).run(uid(`${spec.key}/scene/${s}`), projectId, s, i));
      spec.tracks.forEach((t, i) => {
        const r = t.row;
        if (!r) return;
        const id = ids.get(t) as string;
        const scene = uid(`${spec.key}/scene/${r.scene}`);
        if (r.table === 'tracks') {
          db.prepare(
            `INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, pan, muted, soloed, binding_status, plugin_id, instrument_plugin_id, preset_state) VALUES (?, ?, ?, ?, ?, ?, ?, 0.8, 0, ?, ?, ?, ?, ?, ?)`
          ).run(id, projectId, scene, i, r.name, r.role ?? null, JSON.stringify([{ pitch: 36, velocity: 100, startTime: 0, duration: 0.5 }]), r.muted ? 1 : 0, r.soloed ? 1 : 0, r.status ?? 'bound', r.plugin ?? null, r.instrument ?? null, r.preset ?? null);
        } else if (r.table === 'audio_tracks') {
          db.prepare(`INSERT INTO audio_tracks (id, project_id, scene_id, track_index, display_name, raw_file_path, file_name, volume, offset_samples, binding_status) VALUES (?, ?, ?, ?, ?, ?, ?, 0.7, 0, 'bound')`).run(id, projectId, scene, i, r.name, r.file ?? null, path.basename(r.file ?? ''));
        } else {
          const sid = uid(`${spec.key}/sample/${i}`);
          db.prepare(`INSERT INTO samples (id, filename, file_path, md5_hash) VALUES (?, ?, ?, 'md5-synthetic')`).run(sid, path.basename(r.file ?? ''), r.file ?? '');
          db.prepare(`INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, display_name, volume, binding_status) VALUES (?, ?, ?, ?, ?, 0.7, 'bound')`).run(id, projectId, scene, sid, r.name);
        }
        if (t.freeze) {
          db.prepare(`INSERT INTO track_freezes (id, project_id, scene_id, track_id, track_kind, freeze_hash, wav_path, is_active, created_at, snapshot_json, chain_state_json) VALUES (?, ?, ?, ?, 'synth', 'h', '/synthetic.wav', 1, '2026-11-12', ?, ?)`).run(
            uid(`${spec.key}/freeze/${i}`), projectId, scene, id, t.freeze.snapshot ? JSON.stringify(t.freeze.snapshot) : null, t.freeze.chainState ? JSON.stringify(t.freeze.chainState) : null
          );
        }
        if (t.fxBlob) db.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, 'sas.track-fx', ?, 'scene', ?, ?, ?)`).run(uid(`${spec.key}/fx/${i}`), projectId, scene, `track:${id}:externalFx`, JSON.stringify(t.fxBlob));
      });
      for (const b of spec.buses ?? []) {
        db.prepare(`INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, 'panelBus', ?)`).run(uid(`${spec.key}/bus/${b.plugin}`), b.plugin, projectId, uid(`${spec.key}/scene/${b.scene}`), JSON.stringify(b.blob));
      }
      if (spec.arrangement) db.prepare(`INSERT INTO arrangements (id, project_id, name) VALUES (?, ?, 'Song')`).run(uid(`${spec.key}/arrangement`), projectId);
      if (spec.notes) db.prepare(`INSERT INTO project_notes (project_id, body, updated_at) VALUES (?, ?, '2026-11-12')`).run(projectId, spec.notes);
    })();
    const xml = editXml(spec, ids);
    writeGuardedCopy(sasproj, xml, mediaDir); // S-615: the one guard for every lab Edit copy
    out.push({ spec, projectId, sasproj, editJson: editJson(spec, ids, xml) });
  }
  return { root, userData, dbPath, mediaDir, db, projects: out };
}
