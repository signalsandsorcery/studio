/**
 * S-485 (red team S3, S7, M12): the renderer's reload merge over a core project's DTO (core-dto-adapter.ts).
 *   - S3: a prompt the UI holds survives every reload (the DTO's `updated_at` is null: "nothing newer than memory").
 *   - S7: the core's chord progression replaces what the UI holds (an agent's scene.setChords must show), and a
 *     scene the core holds no chords for never gets the renderer's default progression.
 */
import { LoopProjectService } from '../loop-project-service';
import { createLoopProject, type LoopProject } from '../../models/LoopProject';
import { parseCoreSnapshot } from '../../../main/services/core-document';
import { currentProjectDto } from '../../../main/services/core-dto-adapter';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, snapshot, songProject } from '../../../main/services/__tests__/fixtures/core-s3-transcripts';

let dto: unknown = null;
const mockGetCurrentProject = jest.fn(async () => dto);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = {
  projectBinding: {
    getCurrentProject: mockGetCurrentProject,
  },
  logging: { tag: jest.fn() },
};

function serve(project: Record<string, unknown>): void {
  // Read after the UI edit (as a reload always is): a per-read stamp would be newer than memory.
  const parsed = parseCoreSnapshot(snapshot({ seq: 3, project }), Date.now() + 60_000);
  if (!parsed.ok) throw new Error(parsed.why);
  dto = currentProjectDto(parsed.value, { id: PROJECT_REF_ID, path: PACKAGE_PATH });
}

function withVerseChords(segments: Array<{ start: number; end: number; root: string; quality: string }>): Record<string, unknown> {
  const p = songProject();
  const verse = (p.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] ?? {};
  verse.chords = { locked: false, seed: null, segments };
  return p;
}

function proj(service: LoopProjectService): LoopProject {
  return (service as unknown as { currentProject: LoopProject }).currentProject;
}

describe('LoopProjectService.reloadTracks on a core project', () => {
  let service: LoopProjectService;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    service = new LoopProjectService();
    const project = createLoopProject('Song');
    project.id = PROJECT_REF_ID;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).currentProject = project;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['switch', 'same', 'clear'])('S-1115: discard an old track read after %s', async (mode) => {
    serve(songProject());
    const old = dto;
    let resolve!: (value: unknown) => void;
    mockGetCurrentProject.mockImplementationOnce(() => new Promise<unknown>(r => { resolve = r; }));
    const pending = service.reloadTracks();
    if (mode === 'clear') {
      service.clearProject();
    } else {
      serve(songProject());
      const next = (dto as { project: { id: string; tempo: number } }).project;
      if (mode === 'switch') next.id = 'core:/scratch/second.sasproject';
      next.tempo = 153;
      await service.reloadTracks();
      expect(proj(service).tempo).toBe(153);
    }
    const before = JSON.stringify(proj(service));
    const updated = jest.fn();
    service.on('project-updated', updated);
    resolve(old);
    await pending;
    expect(updated).not.toHaveBeenCalled();
    expect(JSON.stringify(proj(service))).toBe(before);
  });

  it('S-1115: discard a delayed chord reply after a newer full reload', async () => {
    let resolve!: (value: unknown) => void;
    mockGetCurrentProject.mockImplementationOnce(() => new Promise<unknown>(r => { resolve = r; }));
    const pending = service.reloadChordProgression();
    serve(songProject());
    await service.reloadTracks();
    const before = JSON.stringify(proj(service));
    const updated = jest.fn();
    service.on('chord-progression-updated', updated);
    resolve({ success: true, project: { id: PROJECT_REF_ID, chordProgression: {
      key: { tonic: 'D', mode: 'minor' }, chords: [{ root: 'D', quality: 'min' }]
    } } });
    await pending;
    expect(updated).not.toHaveBeenCalled();
    expect(JSON.stringify(proj(service))).toBe(before);
  });

  it('S-1115: a paired read adopts tracks and chords from one snapshot', async () => {
    serve(withVerseChords([{ start: 0, end: 4 * 192_000, root: 'D', quality: 'min' }]));
    mockGetCurrentProject.mockClear();
    const updated = jest.fn();
    service.on('chord-progression-updated', updated);
    await service.reloadTracks({ withChords: true });
    expect(mockGetCurrentProject).toHaveBeenCalledTimes(1);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(proj(service).currentLoop.chordProgression.chords[0]).toBe('D:min');
  });

  it('S-1115: a newly empty active scene cannot retain the previous loop chords', async () => {
    serve(songProject());
    await service.reloadTracks({ withChords: true });
    expect(proj(service).currentLoop.chordProgression.chords.length).toBeGreaterThan(0);
    serve(withVerseChords([]));
    await service.reloadTracks({ withChords: true });
    expect(proj(service).currentLoop.chordProgression.chords).toEqual([]);
  });

  it('S-1115: a quiet same-ID reopen replaces prompts and drops pre-reopen replies', async () => {
    serve(songProject());
    await service.observeCoreOpening('binding-1');
    await service.reloadTracks();
    const bass = proj(service).currentLoop.tracks.find(t => t.id === IDS.bass);
    if (!bass) throw new Error('no bass');
    bass.prompt = 'unsaved previous opening';
    const old = dto;
    let resolve!: (value: unknown) => void;
    mockGetCurrentProject.mockImplementationOnce(() => new Promise<unknown>(r => { resolve = r; }));
    const previous = service.reloadTracks();
    serve(songProject());
    (dto as { project: { tempo: number } }).project.tempo = 153;
    mockGetCurrentProject.mockClear();
    await service.observeCoreOpening('binding-2');
    await service.observeCoreOpening('binding-2');
    resolve(old);
    await previous;
    expect(mockGetCurrentProject).toHaveBeenCalledTimes(1);
    expect(proj(service).tempo).toBe(153);
    expect(proj(service).currentLoop.tracks.find(t => t.id === IDS.bass)?.prompt).not.toBe('unsaved previous opening');
  });

  it('#591: a reloaded track takes its engine id and index from the DTO\'s guid / index (no legacy reaperGuid key)', async () => {
    serve(songProject());
    await service.reloadTracks();
    const bass = (proj(service).currentLoop.tracks ?? []).find((t) => t.id === IDS.bass);
    if (!bass) throw new Error('no bass');
    expect(bass.engineTrack?.trackGuid).toBe(IDS.bass);
    expect(typeof bass.engineTrack?.trackIndex).toBe('number');
    const dtoTrack = (dto as { project: { tracks: Array<Record<string, unknown>> } }).project.tracks.find((t) => t.id === IDS.bass);
    expect(dtoTrack).not.toHaveProperty('reaperGuid');
    expect(dtoTrack).not.toHaveProperty('reaperIndex');
  });

  it('S3: an in-memory prompt survives a reload of the core DTO', async () => {
    serve(songProject());
    await service.reloadTracks();
    const tracks = proj(service).currentLoop.tracks ?? [];
    expect(tracks.map((t) => t.id)).toContain(IDS.bass);
    const bass = tracks.find((t) => t.id === IDS.bass);
    if (!bass) throw new Error('no bass');
    bass.prompt = 'warm round bass';
    bass.updatedAt = new Date();
    await service.reloadTracks();
    await service.reloadTracks();
    expect(proj(service).currentLoop.tracks.find((t) => t.id === IDS.bass)?.prompt).toBe('warm round bass');
  });

  it('S7: the core\'s chords replace what the UI holds, and a scene with none gets no default progression', async () => {
    serve(songProject());
    await service.reloadTracks();
    const verseChords = (): unknown[] =>
      (proj(service).scenes.find((s) => s.id === IDS.verse)?.chordProgression.chords ?? []) as unknown[];
    expect(verseChords()).toHaveLength(16);
    // An agent sets the verse to D minor all through: the next reload must show it, whatever the UI held.
    serve(withVerseChords([{ start: 0, end: 4 * 192_000, root: 'D', quality: 'min' }]));
    await service.reloadTracks();
    expect(verseChords().every((c) => (c as { root: string }).root === 'D')).toBe(true);
    const chorus = proj(service).scenes.find((s) => s.id === IDS.chorus);
    expect(chorus?.chordProgression.chords).toEqual([]);
    expect(chorus?.chordProgression.key).toEqual({ tonic: 'A', mode: 'minor' });
  });
});
