/**
 * What a chord change and a note generation do, step by step: the calls to the engine and the project, the events the
 * page gets, and what is left in the model. A track of the scene is written again after its chords change.
 */
import { LoopProjectService } from '../loop-project-service';
import { createLoopProject } from '../../models/LoopProject';

type Made = { service: LoopProjectService; scene: any; track: any; steps: string[]; call: jest.Mock };

function song(answer: unknown): Made {
  const steps: string[] = [];
  const service = new LoopProjectService();
  const call = jest.fn(async (name: string, params: Record<string, unknown>) => {
    steps.push(`engine ${name}`);
    if (name === 'dsl_delete_item') return { success: true, itemsDeleted: 2 };
    void params;
    return answer;
  });
  const project = createLoopProject('Song') as any;
  const scene = project.scenes[0];
  const track = { id: 't1', index: 3, sceneId: scene.id, prompt: 'warm bass', role: undefined, engineTrack: { trackIndex: 3, trackGuid: 'g1', trackName: 'Bass', locked: true }, ui: { generating: false } };
  project.currentLoop.tracks = [track];
  Object.assign(service as any, { mcpClient: { callTool: call, on: jest.fn(), off: jest.fn(), isConnected: () => true }, currentProject: project });
  jest.spyOn(service as any, 'isMCPAvailable').mockReturnValue(true);
  jest.spyOn(service as any, 'scheduleAutoSave').mockImplementation(() => { steps.push('autosave'); });
  const tell = (name: string) => jest.fn(async (...args: unknown[]) => { steps.push(`project ${name}${name === 'status' ? ` ${String(args[1])}` : ''}`); return { success: true }; });
  Object.assign(window, { electronAPI: { projectBinding: { saveSceneChordProgression: tell('chords'), updateSceneGenerationStatus: tell('status') } } });
  for (const event of ['chord-progression-updated', 'project-updated', 'track-updated', 'generation-started', 'generation-completed', 'generation-failed']) service.on(event, () => { steps.push(`page ${event}`); });
  return { service, scene, track, steps, call };
}

const NOTES = [{ start_qn: 0, dur_qn: 4, pitch: 41, vel: 90, chan: 0 }];

describe('a chord change writes the scene\'s tracks again', () => {
  beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined); });
  afterEach(() => { Reflect.deleteProperty(window, 'electronAPI'); jest.restoreAllMocks(); });

  it('saves the chords, then clears the track and asks for notes with them; the notes and the sound are in the model', async () => {
    const { service, scene, track, steps, call } = song({ success: true, changes: { preset_category: 'Basses-Low', preset_name: 'Deep', notes: NOTES } });
    await service.updateChordProgression(['F:maj', 'F:maj', 'G:min'], { tonic: 'F', mode: 'major' }, scene.id);
    expect(steps).toEqual([
      'project chords', 'page chord-progression-updated', 'page project-updated', 'autosave',
      'page generation-started', 'page track-updated', 'project status in_progress',
      'engine dsl_delete_item', 'engine dsl_generate_midi',
      'page track-updated', 'page project-updated',
      'page generation-completed', 'page track-updated', 'autosave', 'project status success',
    ]);
    expect(call.mock.calls[0]).toEqual(['dsl_delete_item', { track: 3, all: true }]);
    expect(call.mock.calls[1]![1]).toMatchObject({ track: 'Bass', trackGuid: 'g1', description: 'warm bass', chordProgression: 'F:maj - F:maj - G:min', bars: 4, position: 0, context: expect.stringMatching(/^Tempo: \d+ BPM, Chord Progression: F:maj - F:maj - G:min$/) });
    expect(scene.chordProgression).toMatchObject({ chords: ['F:maj', 'F:maj', 'G:min'], key: { tonic: 'F', mode: 'major' } });
    expect(track).toMatchObject({ role: 'bass', presetName: 'Deep', presetCategory: 'Basses-Low', ui: { generating: false }, midiData: { notes: [{ startTime: 0, duration: 4, pitch: 41, velocity: 90, channel: 0 }] } });
    expect(track.ui.error).toBeUndefined();
  });

  it('a refused generation says so on the track and the scene, and the next one is taken', async () => {
    const { service, scene, track, steps } = song({ success: false, error: 'no notes today' });
    await service.updateChordProgression(['C:maj'], undefined, scene.id);
    expect(steps.slice(-5)).toEqual(['engine dsl_delete_item', 'engine dsl_generate_midi', 'page generation-failed', 'page track-updated', 'project status failed']);
    expect(track.ui).toMatchObject({ generating: false, error: 'no notes today' });
    steps.length = 0;
    await service.updateChordProgression(['D:min'], undefined, scene.id);
    expect(steps).toContain('engine dsl_generate_midi');
  });
});
