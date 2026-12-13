/**
 * @jest-environment node
 *
 * S-373 (contract 0.12.0): the editor's ⌘C of a region that starts or ends inside a bar writes a BEAT
 * clipboard (`v: 2`, one cell per beat). The session clipboard's IPC shape check used to accept `v: 1`
 * only, so such a copy was refused ("Not an arrangement clipboard.") and ⌘V pasted nothing. Now a v2
 * region is accepted — checked lane by lane, the shape mgmt relayed from the contract:
 * { kind: 'region', v: 2, lengthBeats, label, lanes: [{ trackId, offsetBeats, cells: (ClipBar | null)[],
 * treatments: [{ beat, type, params? }], splits?: number[] }] } — and v1 / sections are exactly as before.
 */
import {
  asArrangementId,
  asSceneId,
  asTrackId,
  copyRegion,
  seedDoc,
  type ArrangementClipboard,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  // S-372: the arrangement handlers resolve the project through resolveBoundProject (the bind window).
  projectBindingService: {
    getCurrentProject: (): { id: string } => ({ id: 'p1' }),
    resolveBoundProject: (): { id: string } => ({ id: 'p1' }),
  },
}));

import { registerArrangementHandlers } from '../arrangement';
import { arrangementClipboard, isArrangementClipboard } from '../../services/arranger/arrangement-clipboard';

const catalog: SceneCatalog = {
  scenes: [
    { id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: asSceneId('jig'), name: 'Jig', loopBars: 2, meter: '6/8' },
  ],
  tracks: [
    { id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' },
    { id: asTrackId('fiddle'), homeSceneId: asSceneId('jig'), panelId: 'synth', name: 'Fiddle' },
  ],
};
let n = 0;
const doc = seedDoc(catalog, null, { arrangementId: asArrangementId('a1'), projectId: 'p1', name: 'Song', newId: () => `s${++n}` });
const wholeBars = copyRegion(doc, catalog, { spans: [{ trackId: asTrackId('kick'), fromBar: 1, toBar: 2 }] }) as ArrangementClipboard;
/** The kick's first two beats: a beat clipboard, as the editor writes it (through JSON, as IPC carries it). */
const beats = JSON.parse(JSON.stringify(copyRegion(doc, catalog, { spans: [{ trackId: asTrackId('kick'), fromBar: 1, toBar: 1, toBeat: 2 }] }))) as ArrangementClipboard;

const call = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({}, ...args);
};

beforeAll(() => registerArrangementHandlers());
beforeEach(() => arrangementClipboard.set('p1', null, 'editor'));

describe('a beat (v2) region clipboard', () => {
  it('the contract writes v2 for a copy that ends inside a bar, v1 for whole bars', () => {
    expect(wholeBars).toMatchObject({ kind: 'region', v: 1, lengthBars: 2 });
    expect(beats).toMatchObject({ kind: 'region', v: 2, lengthBeats: 2 });
  });

  it('is accepted by the shape check, and by the IPC set (it used to be refused)', async () => {
    expect(isArrangementClipboard(beats)).toBe(true);
    expect(await call('arrangement:clipboardSet', beats)).toEqual({ ok: true, data: true });
    expect(await call('arrangement:clipboardGet')).toEqual({ ok: true, data: beats });
  });

  it('a beat copy across a 6/8 bar too (eighths: 6 cells a bar)', () => {
    const jigBar = copyRegion(doc, catalog, { spans: [{ trackId: asTrackId('fiddle'), fromBar: 5, fromBeat: 4, toBar: 6, toBeat: 2 }] });
    expect(jigBar).toMatchObject({ v: 2, lengthBeats: 5 });
    expect(isArrangementClipboard(JSON.parse(JSON.stringify(jigBar)))).toBe(true);
  });

  it('v1 regions and sections are judged exactly as before', () => {
    expect(isArrangementClipboard(wholeBars)).toBe(true);
    expect(isArrangementClipboard({ kind: 'sections', v: 1, label: 'Verse', items: [] })).toBe(true);
    expect(isArrangementClipboard({ kind: 'region', v: 1, label: 'x', lanes: [] })).toBe(true);
    expect(isArrangementClipboard({ kind: 'region', v: 1, label: 'x' })).toBe(false);
    expect(isArrangementClipboard({ kind: 'sections', v: 2, label: 'x', items: [] })).toBe(false);
    expect(isArrangementClipboard({ kind: 'region', v: 3, label: 'x', lengthBeats: 1, lanes: [] })).toBe(false);
  });

  it('a malformed v2 is refused, field by field', async () => {
    const lane = (beats as unknown as { lanes: Array<Record<string, unknown>> }).lanes[0];
    const v2 = (patch: Record<string, unknown>, lanePatch?: Record<string, unknown>): unknown => ({
      ...beats,
      ...patch,
      ...(lanePatch ? { lanes: [{ ...lane, ...lanePatch }] } : {}),
    });
    const bad: unknown[] = [
      v2({ lengthBeats: undefined }),
      v2({ lengthBeats: -1 }),
      v2({ lengthBeats: 1.5 }),
      v2({ lanes: 'x' }),
      v2({ label: 3 }),
      v2({ kind: 'sections' }),
      v2({}, { trackId: '' }),
      v2({}, { offsetBeats: -2 }),
      v2({}, { cells: 'x' }),
      v2({}, { cells: [{ gainDb: 1 }] }), // a cell needs its phase
      v2({}, { cells: [{ phaseBeats: 0, gainDb: 'loud' }] }),
      v2({}, { treatments: [{ bar: 1, type: 'stutter' }] }), // v2 treatments are by beat
      v2({}, { treatments: [{ beat: 0, type: 7 }] }),
      v2({}, { treatments: [{ beat: 0, type: 'stutter', params: [] }] }),
      v2({}, { splits: [1.5] }),
      v2({}, { treatments: undefined }),
    ];
    for (const value of bad) {
      expect({ value, ok: isArrangementClipboard(value) }).toEqual({ value, ok: false });
    }
    expect(await call('arrangement:clipboardSet', bad[0])).toMatchObject({ ok: false, error: 'Not an arrangement clipboard.' });
    // The good parts of the shape pass: cells null / with every optional field, treatments with params, splits.
    const full = v2({}, {
      cells: [null, { phaseBeats: 1, gainDb: -3, fadeInBeats: 1, fadeOutBeats: 0.5 }],
      treatments: [{ beat: 0, type: 'stutter', params: { rate: 16 } }],
      splits: [1],
    });
    expect(isArrangementClipboard(full)).toBe(true);
  });
});
