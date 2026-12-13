/**
 * @jest-environment node
 *
 * S-591C (D-879), part C: the legacy handlers of these tools read the bound legacy project from the music DB after
 * their project gate. No legacy project is ever bound once the DB is retired (D-672: `getCurrentProject()` is null for
 * the whole process), and on a core project the registry never runs these handlers (arranger_push / create_draft /
 * status / export_ableton are refused there, unsupported: arrangement; the others run their core handlers). So the
 * gate always answered, and that answer is what the handlers give now, with no DB read.
 *
 * Each tool is called twice: as production calls it (nothing bound: the real gate's refusal) and with a legacy project
 * stubbed as bound (the state that cannot happen: the same refusal, still no DB read and no binding-store method).
 */
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const mockGetDatabase = jest.fn((): never => {
  throw new Error('the music DB must not be read');
});
const mockCurrentProject = jest.fn((): unknown => null);

const mockEngineDeleteTrack = jest.fn(async (): Promise<unknown> => ({ ok: true }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<unknown> => ({ deleteTrack: mockEngineDeleteTrack }),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  // Only the gate's read exists; any other member (a DB method) is undefined and would throw if asked.
  projectBindingService: { getCurrentProject: () => mockCurrentProject() },
}));

import { arrangerTools } from '../arranger-tools';
import { lyricsTools } from '../lyrics-tools';
import { exportTools } from '../export-audio';
import { projectDocumentTools } from '../project-document-tools';
import { projectIntegrityTools } from '../project-integrity-tools';
import { sampleLibraryTools } from '../sample-library-tools';
import { TOOL_ASYNC_JOBS, TOOL_PREREQUISITES } from '../../services/prerequisite-graph.generated';

const ALL: ToolDefinition[] = [...arrangerTools, ...lyricsTools, ...exportTools, ...projectDocumentTools, ...projectIntegrityTools, ...sampleLibraryTools];
function tool(name: string): ToolDefinition {
  const t = ALL.find((d) => d.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Every tool whose legacy body is gone, with params that would have passed its own input checks. */
const CASES: Array<[string, Record<string, unknown>]> = [
  ['arranger_push', { force: true }],
  ['arranger_create_draft', { seed: 1 }],
  ['arranger_status', {}],
  ['arranger_export_ableton', { draftId: 'draft-1' }],
  ['lyrics_get', {}],
  ['lyrics_set_section', { instanceId: 'inst-1', lines: ['a line'] }],
  ['lyrics_set_description', { description: 'a song' }],
  ['export_audio', { output: '/nowhere/scene.wav' }],
  ['export_track_audio', { track: 'bass', output: '/nowhere/bass.wav' }],
  ['export_midi_bundle', { output: '/nowhere/midi.zip' }],
  ['project_save', {}],
  ['project_save_as', { outputPath: '/nowhere/song.sas' }],
  ['project_dependencies', {}],
  ['project_export', { outputPath: '/nowhere/song.sasproj' }],
  // PR A of item 4: the binding store's audio-track read / row delete, reached through an `as unknown as` cast
  ['audio_track_list', {}],
  ['audio_track_delete', { trackId: 'at-1', engineTrackId: 'eng-9' }],
];

const BOUND = { id: 'legacy-project', name: 'Song', activeSceneId: 'scene-1' };

beforeEach(() => {
  mockGetDatabase.mockClear();
  mockEngineDeleteTrack.mockClear();
  mockCurrentProject.mockReset();
  mockCurrentProject.mockReturnValue(null);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

function expectNoProjectBound(name: string, r: OperationResult): void {
  expect(r.success).toBe(false);
  expect(r.error).toBe('No project bound');
  expect(r.message).toBe(name === 'export_audio' ? 'No project bound' : `Cannot ${name.replace(/_/g, ' ')}: no project is currently bound`);
  expect(r.remediation?.category).toBe('no_project_bound');
}

describe('S-591C: the legacy tool bodies that read the music DB are gone; the gate answer stays', () => {
  it.each(CASES)('%s answers no_project_bound as production did (nothing bound)', async (name, params) => {
    const r = await tool(name).handler(params);
    expectNoProjectBound(name, r);
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(mockEngineDeleteTrack).not.toHaveBeenCalled();
  });

  it.each(CASES)('%s answers the same with a legacy project stubbed as bound, reading no DB', async (name, params) => {
    mockCurrentProject.mockReturnValue(BOUND);
    const r = await tool(name).handler(params);
    expectNoProjectBound(name, r);
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(mockEngineDeleteTrack).not.toHaveBeenCalled();
  });

  it('the input checks that ran before the gate still answer first', async () => {
    const audio = await tool('export_audio').handler({});
    expect(audio.error).toBe('missing output');
    const trackAudio = await tool('export_track_audio').handler({ track: 'bass' });
    expect(trackAudio.error).toBe('missing output');
    const midi = await tool('export_midi_bundle').handler({});
    expect(midi.error).toBe('missing output');
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('the manifest metadata the removed bodies implied stays (prerequisites and asyncJob, as listed on main)', () => {
    expect(TOOL_PREREQUISITES.export_audio).toEqual(['project_bound', 'scene_exists']);
    expect(TOOL_PREREQUISITES.export_track_audio).toEqual(['project_bound', 'track_exists']);
    expect(TOOL_PREREQUISITES.export_midi_bundle).toEqual(['project_bound', 'scene_exists']);
    for (const name of ['export_audio', 'export_track_audio', 'arranger_push', 'arranger_export_ableton']) {
      // The definition declares it for the walker (its job-starting body is gone); its own asyncJob flag stays unset as on
      // main, so the listing (asyncJob || TOOL_ASYNC_JOBS) and the feature census both read what they read before.
      expect(tool(name).manifestAsyncJob).toBe(true);
      expect(tool(name).asyncJob).toBeUndefined();
      expect(TOOL_ASYNC_JOBS.has(name)).toBe(true);
    }
    expect(tool('export_midi_bundle').asyncJob).toBeUndefined();
    expect(TOOL_ASYNC_JOBS.has('export_midi_bundle')).toBe(false);
  });
});
