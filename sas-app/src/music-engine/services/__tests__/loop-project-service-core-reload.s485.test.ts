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
