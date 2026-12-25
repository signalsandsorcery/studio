/**
 * @jest-environment node
 *
 * A song file saved on the Web, opened on Desktop: always a new project, in one Undo step; the file is only read, and
 * what could not come across is told by name. The file is made by the Web's own writer and read by its own reader.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { asArrangementId, seedDoc } from '@signalsandsorcery/arranger-contract';
import { buildSasplayZip } from '../../../renderer/services/browserSasplayExport';
import { parseSasplayZip } from '../../../renderer/services/browserSasplayImport';
import { openWebSong, type WebSongOpenDeps } from '../web-song-open';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
const verse = { id: 'verse', name: 'Verse', contractPrompt: 'warm lofi', bars: 2, timeSignature: '4/4' };
const chorus = { id: 'chorus', name: 'Chorus', bars: 4, timeSignature: '4/4' };
const track = (id: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, pluginId: SYNTH, sceneId: 'verse', name: id, role: 'lead', contentType: 'midi', volume: 0.75, pan: 0, muted: false, soloed: false,
  midiClip: { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }] }, ...more,
});

const arrangement = () => seedDoc({
  scenes: [{ id: 'verse', name: 'Verse', loopBars: 2, meter: '4/4' }, { id: 'chorus', name: 'Chorus', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: 'Lead', name: 'Lead', role: null, homeSceneId: 'verse' }],
} as never, null, { arrangementId: asArrangementId('a1'), projectId: 'web-1', name: 'Song' });

let dir: string;
let file: string;
let calls: string[];

function write(more: Record<string, unknown> = {}): Uint8Array {
  const bytes = buildSasplayZip({ projectId: 'web-1', projectName: 'My song', bpm: 92.5, activeSceneId: 'chorus', scenes: [verse, chorus],
    tracks: [track('Lead', { rowOrder: 1 }), track('Pad', { rowOrder: 0 }), track('Kick', { pluginId: DRUMS, sceneId: 'chorus', role: 'kick' })], ...more } as never).bytes;
  fs.writeFileSync(file, bytes);
  return bytes;
}
function deps(over: Partial<WebSongOpenDeps> = {}): WebSongOpenDeps {
  return {
    parse: (bytes) => parseSasplayZip(bytes as never) as never,
    create: jest.fn(async (name: string) => {
      calls.push(`new ${name}`);
      return { success: true, projectId: 'core:/m/My song.sasproject', projectPath: '/m/My song.sasproject', projectName: name };
    }),
    projectUuid: () => 'new-project',
    stillOpen: () => true,
    submit: async (intent) => {
      calls.push(intent.command === 'scene.insert' ? `scene ${(intent.params.scene as { name: string }).name}` : intent.command);
      return { ok: true };
    },
    writePrompt: async (_scene, prompt) => { calls.push(`prompt ${prompt}`); return { ok: true }; },
    setPanelData: async (_plugin, _scene, key) => { calls.push(`panel ${key}`); return { ok: true }; },
    asPanel: async (_plugin, _scene, method, args) => { calls.push(`${method} ${JSON.stringify(args.slice(1))}`); return { ok: true }; },
    loadDefaultSound: async (pluginId) => { calls.push(`sound ${pluginId}`); return { ok: true }; },
    activate: async () => { calls.push('activate'); return { ok: true }; },
    asOneStep: async (_projectId, fn) => { calls.push('step['); try { return await fn(); } finally { calls.push(']'); } },
    ...over,
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-song-'));
  file = path.join(dir, 'My song.sasplay');
  calls = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('a Web song file opened on Desktop', () => {
  it('is a new project with its scenes in order, in one Undo step; the file is not changed', async () => {
    const bytes = write();
    const r = await openWebSong(file, undefined, deps());
    expect(r).toMatchObject({ success: true, projectId: 'core:/m/My song.sasproject', projectName: 'My song' });
    expect(calls).toEqual(['new My song', 'step[', 'project.setTempo', 'scene Chorus', 'activate', 'scene Verse', 'prompt warm lofi',
      'panel panelTrackOrder', `sound ${SYNTH}`, `sound ${SYNTH}`, ']']);
    expect(Buffer.compare(fs.readFileSync(file), Buffer.from(bytes))).toBe(0);
    expect(fs.readdirSync(dir)).toEqual(['My song.sasplay']);
  });

  // The page chooses the first scene of a project that has none chosen, so there must be no moment with scenes and none chosen but the song's own.
  it.each([['chorus', ['Verse', 'Chorus', 'Outro']], ['outro', ['Verse', 'Chorus', 'Outro']], ['verse', ['Verse', 'Chorus', 'Outro']]])('the scene that was open (%s) is chosen before another one is there, and all keep their order', async (activeSceneId, order) => {
    write({ activeSceneId, scenes: [verse, chorus, { ...chorus, id: 'outro', name: 'Outro' }] });
    const names: string[] = [];
    const ids: string[] = [];
    let chosen: string | null = null;
    const withoutOne: string[][] = [];
    await openWebSong(file, undefined, deps({
      submit: async ({ command, params }) => {
        if (command !== 'scene.insert') return { ok: true };
        if (ids.length > 0 && chosen === null) withoutOne.push([...names]);
        const { id, name } = params.scene as { id: string; name: string };
        names.splice(params.index as number, 0, name);
        ids.splice(params.index as number, 0, id);
        return { ok: true };
      },
      activate: async (id) => { chosen = names[ids.indexOf(id)] ?? null; return { ok: true }; },
    }));
    expect(names).toEqual(order);
    expect(withoutOne).toEqual([]);
    expect(String(chosen).toLowerCase()).toBe(activeSceneId);
  });

  const DUCK = { amount: 0.8, presetId: 'hard', source: 'four-floor', length: '1/4' };
  const shaped = (): Uint8Array => write({
    scenes: [{ ...verse, panelBuses: { [SYNTH]: { volumeDb: 0, muted: false, soloed: false, duck: DUCK, motion: { amount: 0.5, rateQn: 1 } } } }, chorus],
    tracks: [track('Lead', { meta: { volumeLane: [{ time: 0, db: 0 }, { time: 2, db: -30 }] } })],
  });

  it('sets ducking, Motion and a volume curve by the panels\' own calls, after the scenes and inside the same step', async () => {
    shaped();
    await openWebSong(file, undefined, deps());
    const at = (start: string) => calls.findIndex((call) => call.startsWith(start));
    expect(calls).toContain('setPanelBusSidechain [0.8,"hard","four-floor","1/4"]');
    expect(calls).toContain('setTrackVolumeAutomation [[{"time":0,"db":0},{"time":2,"db":-30}]]');
    expect(calls[at('setPanelBusMotion')]).toContain('"amount":0.5');
    for (const call of ['setPanelBusSidechain', 'setPanelBusMotion', 'setTrackVolumeAutomation']) {
      expect(at(call)).toBeGreaterThan(at('scene Verse'));
      expect(at(call)).toBeLessThan(at(']'));
    }
  });

  it('names what of them the project refused, and keeps the song', async () => {
    shaped();
    const r = await openWebSong(file, undefined, deps({ asPanel: async (_p, _s, method) => (method === 'setPanelBusMotion' ? { ok: true } : { ok: false, error: 'refused' }) }));
    expect(r).toMatchObject({ success: true });
    const said = (r as { warnings: string[] }).warnings;
    expect(said).toContain('The volume curve of Lead did not come across: refused');
    expect(said).toContain('Ducking (Verse: Synths) did not come across: refused');
    expect(said.join()).not.toContain('Motion');
  });

  it('says when the scene that was open in the song could not be chosen', async () => {
    write();
    const r = await openWebSong(file, undefined, deps({ activate: async () => ({ ok: false, error: 'no such scene' }) }));
    expect(r).toMatchObject({ success: true, warnings: expect.arrayContaining(['The scene that was open in the song was not chosen: no such scene']) });
  });

  it('gives the arrangement the new project\'s own id', async () => {
    write({ arrangement: arrangement() });
    let sent: Record<string, unknown> | null = null;
    const r = await openWebSong(file, undefined, deps({ submit: async (i) => { if (i.command === 'arrangement.insert') sent = i.params; return { ok: true }; } }));
    expect(r.success).toBe(true);
    expect(sent).toMatchObject({ doc: { projectId: 'new-project' } });
    const { arrangementId, doc } = sent as unknown as { arrangementId: string; doc: { id: string } };
    expect(arrangementId).toEqual(expect.any(String));
    expect(arrangementId).toBe(doc.id);
  });

  it('names the tracks that play the default instrument, and apart from them the ones that are silent', async () => {
    write({ tracks: [track('Lead'), track('Kick', { pluginId: DRUMS }), track('Loop', { contentType: 'sample' })] });
    const r = await openWebSong(file, undefined, deps());
    const said = r.success ? r.warnings : [];
    expect(said.find((w) => w.includes('default instrument'))).toMatch(/Lead/);
    expect(said.find((w) => w.includes('silent'))).toMatch(/Kick/);
    expect(said.find((w) => w.includes('silent'))).not.toMatch(/Lead/);
    expect(said.find((w) => w.includes('no audio'))).toMatch(/Loop/);
  });

  it('tells a track that played the musician\'s own sample from one that only needs a sound', async () => {
    write({ tracks: [track('My kick', { pluginId: DRUMS, meta: { presetId: `own:drum:${'a'.repeat(64)}` } }), track('Stock hat', { pluginId: DRUMS, meta: { presetId: 'grimoire:hat' } })] });
    const said = ((await openWebSong(file, undefined, deps())) as { warnings: string[] }).warnings;
    expect(said).toContain('These tracks played your own samples, and a song file holds no audio. Import the samples in this app too, then choose the sound for each: My kick.');
    expect(said).toContain('These tracks are silent until you choose a sound for them: Stock hat.');
  });

  it('a synth that cannot be loaded leaves its track silent, and says why', async () => {
    write({ tracks: [track('Lead')] });
    const r = await openWebSong(file, undefined, deps({ loadDefaultSound: async () => ({ ok: false, error: 'Surge XT is not installed.' }) }));
    const said = r.success ? r.warnings.join('\n') : '';
    expect(said).toMatch(/silent[^\n]*Lead/);
    expect(said).toContain('Surge XT is not installed.');
    expect(said).not.toContain('default instrument');
  });

  it.each<[string, () => void, RegExp]>([
    ['a file that is not a song', () => fs.writeFileSync(file, 'hello'), /./],
    ['a song without a scene', () => void write({ scenes: [], tracks: [] }), /./],
    ['a file that is gone', () => undefined, /could not be read/],
  ])('%s is refused in words before the open project is touched', async (_what, make, words) => {
    make();
    const d = deps();
    const r = await openWebSong(file, undefined, d);
    expect(r.success).toBe(false);
    expect(r.success ? '' : r.error).toMatch(words);
    expect(d.create).not.toHaveBeenCalled();
  });

  it('a new project that cannot be made is that refusal', async () => {
    write();
    const r = await openWebSong(file, undefined, deps({ create: async () => ({ success: false, errorCode: 'ENGINE_UNAVAILABLE', error: 'The engine did not start.' }) }));
    expect(r).toMatchObject({ success: false, errorCode: 'ENGINE_UNAVAILABLE', error: 'The engine did not start.' });
    expect(calls).toEqual([]);
  });

  it('a scene the engine refuses is named; the rest comes across, without the arrangement', async () => {
    write({ arrangement: arrangement() });
    const base = deps();
    const r = await openWebSong(file, undefined, { ...base, submit: async (i, ...rest) =>
      i.command === 'scene.insert' && (i.params.scene as { name: string }).name === 'Verse' ? { ok: false, error: 'too large' } : base.submit(i, ...rest) });
    expect(r.success).toBe(true);
    expect(r.success ? r.warnings.join('\n') : '').toMatch(/Verse[^\n]*too large/);
    expect(r.success ? r.warnings.join('\n') : '').toMatch(/arrangement/i);
    expect(calls).toContain('scene Chorus');
    expect(calls.filter((c) => /arrangement|prompt|panelTrackOrder/.test(c))).toEqual([]);
  });

  it('with no scene across it is a failure that names the empty project, which is kept', async () => {
    write();
    const r = await openWebSong(file, undefined, deps({ submit: async () => ({ ok: false, error: 'busy' }) }));
    expect(r).toMatchObject({ success: false, errorCode: 'WEB_SONG_NOT_IMPORTED' });
    expect(r.success ? '' : r.error).toMatch(/busy[\s\S]*\/m\/My song\.sasproject/);
  });

  it('stops when another project is opened meanwhile', async () => {
    write();
    let open = true;
    const base = deps();
    const r = await openWebSong(file, undefined, { ...base, stillOpen: () => open, submit: async (i, ...rest) => { const out = await base.submit(i, ...rest); open = i.command !== 'scene.insert'; return out; } });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING' });
    expect(calls).toEqual(['new My song', 'step[', 'project.setTempo', 'scene Chorus', ']']);
  });
});
