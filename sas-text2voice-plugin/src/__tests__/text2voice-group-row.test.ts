/**
 * The reading's row as a musician uses it: the whole panel on a stand-in studio. A run is not rendered here (it has
 * its own tests): the stand-in below reads what a run reads and writes what a run writes, so a test asks what would be
 * sung, on which voices, with new music or the old.
 */
import type { ArrangementOutline, GenerationServices, GeneratorTrackState } from '@signalsandsorcery/plugin-sdk';
import { createSongLyricsTestHost } from '@signalsandsorcery/plugin-sdk';
import { GeneratorStudio } from '../../../sas-plugin-sdk/test-support/generator-studio';
import { Text2VoiceGeneratorPanel } from '../../Text2VoiceGeneratorPanel';
import { TEXT2VOICE_PLUGIN_ID } from '../reading-anchor';
import { asText2VoiceConfig, type Text2VoiceConfig } from '../voice-meta';

interface Run extends Text2VoiceConfig { newMusic: boolean; newWords: unknown }
const mockRuns: Run[] = [];
/** While this is set, a run goes on until it is resolved. */
let mockHold: Promise<void> | null = null;
const last = (): Run => mockRuns[mockRuns.length - 1];

jest.mock('../text2voice-generation', () => ({
  ...jest.requireActual<object>('../text2voice-generation'),
  generateText2Voice: async (_track: GeneratorTrackState, services: GenerationServices): Promise<void> => {
    const { host } = services;
    const scene = services.activeSceneId!;
    await (mockHold ?? new Promise((done) => setTimeout(done, 0))); // a run takes time: the panel is seen working
    const key = (suffix: string): string => `track:db-1:${suffix}`;
    const config = asText2VoiceConfig(await host.getSceneData(scene, key('text2voiceConfig')))!;
    const newWords = await host.getSceneData(scene, key('text2voiceForceWords'));
    const newMusic = (await host.getSceneData(scene, key('text2voiceForceMelody'))) === true;
    await host.deleteSceneData(scene, key('text2voiceForceWords'));
    await host.deleteSceneData(scene, key('text2voiceForceMelody'));
    mockRuns.push({ ...config, newMusic, newWords });
    if ((newWords as { write?: boolean } | null)?.write) {
      await host.setSceneData(scene, key('text2voiceConfig'), { ...config, text: `written about ${config.topic}` });
      return;
    }
    const mc = await host.getMusicalContext();
    const note = { pitch: 60, startBeat: 0, durationBeats: 4, velocity: 90 };
    await host.setSceneData(scene, key('text2voiceMelody'), {
      voices: Array.from({ length: config.voiceCount }, () => [note]), bpm: mc.bpm, bars: mc.bars, key: mc.key, mode: mc.mode, quarterNotesPerBar: 4,
      composedHarmony: ['choral', 'counterpoint', 'cluster'].includes(config.harmony) ? config.harmony : null,
      ...(config.importedTrackDbId ? { importedFrom: config.importedTrackDbId } : {}),
    });
    await host.setSceneData(scene, key('text2voiceWords'), { phrase: config.text, syllables: config.text.split(' '), source: 'quote' });
    const tracks = await host.getPluginTracks();
    for (let i = 0; i < config.voiceCount; i++) {
      const at = tracks[i] ?? (await services.createFamilyTrack(`-v${i}`));
      await host.writeMidiClip(at.id, { startTime: 0, endTime: 8, tempo: 120, notes: [{ ...note, channel: 0 }] });
      await host.setSceneData(scene, `track:${at.dbId}:text2voiceVoice`, { groupId: 'db-1', voiceIndex: i, label: ['lead', 'alto', 'tenor', 'bass'][i] });
    }
    for (const gone of tracks.slice(config.voiceCount)) await host.deleteTrack(gone.id);
    await services.reloadTracks(true);
  },
}));

let s: GeneratorStudio;
let quiet: jest.SpyInstance[];
let voices: Array<{ name: string }>;
let models: Array<Record<string, unknown>>;
let song: ReturnType<typeof createSongLyricsTestHost>;
const outline = { sections: [
  { instanceId: 'i1', sceneId: 'verse', sceneName: 'Verse', startBar: 1, bars: 4, occurrence: 1 },
  { instanceId: 'i2', sceneId: 'chorus', sceneName: 'Chorus', startBar: 5, bars: 8, occurrence: 1 },
] } as unknown as ArrangementOutline;

async function start(more: Record<string, unknown> = {}): Promise<void> {
  s = new GeneratorStudio(() => ({}), {
    renderVocalLine: async () => ({}),
    listSystemVoices: async () => [...voices],
    listVocalModels: async () => models.map((m) => ({ ...m })),
    installVocalModel: async (id: string) => {
      if (id === 'broken') throw new Error('no network');
      models.find((m) => m.id === id)!.state = 'installed';
      voices.push({ name: 'piper:Amy' });
    },
    uninstallVocalModel: async (id: string) => {
      models.find((m) => m.id === id)!.state = 'not_installed';
      voices = voices.filter((v) => !v.name.startsWith('piper:'));
    },
    listSceneTracks: async () => [{ dbId: 'lead-synth', name: 'Lead synth' }],
    readImportableTrackMidi: async () => ({ clips: [] }),
    ...more,
  });
  const { dbId } = s.put('voice');
  s.data[`track:${dbId}:text2voiceVoice`] = { groupId: dbId, voiceIndex: 0, label: 'lead' };
  await s.open(Text2VoiceGeneratorPanel);
}

beforeEach(async () => {
  quiet = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
  mockRuns.length = 0;
  voices = [{ name: 'Alex' }, { name: 'Vicki' }];
  models = [
    { id: 'amy', label: 'Amy', family: 'piper', sizeMB: 60, license: 'MIT', state: 'not_installed', voices: [] },
    { id: 'broken', label: 'Broken', family: 'piper', sizeMB: 60, license: 'MIT', state: 'error', voices: [] },
  ];
  await start();
});
afterEach(async () => {
  await s.close();
  quiet.forEach((q) => q.mockRestore());
});

const next = (): string => s.at('text2voice-next').textContent ?? '';
const inRow = (n: number, id: string): HTMLElement => s.all(`[data-testid="${id}"]`)[n];
const confirmRow = (): Promise<void> => s.press(s.all('[data-testid$="-confirm"]').slice(-1)[0]);
async function sing(words = 'over the harbour'): Promise<void> {
  await s.enter('text2voice-text', words);
  await s.press('text2voice-generate');
}

describe('the words', () => {
  it('Sing needs words, and sings the words in the box at once, without leaving it first', async () => {
    await expect(s.press('text2voice-generate')).rejects.toThrow('cannot be pressed');
    await sing();
    expect(last()).toMatchObject({ text: 'over the harbour', newMusic: false, newWords: null });
    expect(s.text()).toContain('sang: “over the harbour”');
    expect(s.text()).toContain('Text2Voice · 3 voices');
    expect(s.heard()).toHaveLength(3);
    expect(s.all('[data-testid="sdk-part-label"]').map((e) => e.textContent)).toEqual(['lead', 'alto', 'tenor']);
  });

  it('are kept when you leave the box, and stay while you type and a run comes to its end', async () => {
    await s.enter('text2voice-text', 'kept words', true);
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-text')).toBe('kept words');
    let end = (): void => undefined;
    mockHold = new Promise((done) => { end = done; });
    await sing();
    expect(s.at('sdk-stop-generating').textContent).toBe('Stop');
    await s.enter('text2voice-text', 'half typed');
    end();
    mockHold = null;
    await s.settle();
    expect(s.text()).toContain('sang: “over the harbour”');
    expect(s.value('text2voice-text')).toBe('half typed');
  });

  it('Stop: the run writes no notes, also when it had come as far as that', async () => {
    let end = (): void => undefined;
    mockHold = new Promise((done) => { end = done; });
    await sing();
    await s.press('sdk-stop-generating');
    end();
    mockHold = null;
    await s.settle();
    expect(s.heard()).toEqual([]);
    expect(s.toasts).toEqual([]);
    expect(s.at('text2voice-generate').textContent).toBe('Sing');
  });

  it('✍ with a prompt writes lyrics into the box; without one it takes another phrase; with neither it waits', async () => {
    await expect(s.press('text2voice-new-words')).rejects.toThrow('cannot be pressed');
    await s.enter('text2voice-topic', 'winter trains');
    await s.enter('text2voice-rhyme', 'ABAB');
    await s.press('text2voice-new-words');
    expect(last()).toMatchObject({ topic: 'winter trains', rhymeScheme: 'ABAB', newWords: { write: true } });
    expect(s.value('text2voice-text')).toBe('written about winter trains');
    await s.enter('text2voice-topic', '');
    await s.press('text2voice-new-words');
    expect(last().newWords).toEqual({ write: false });
  });
});

describe('how it is sung', () => {
  it('a setting changed before the project\'s own were read leaves the others, and the words, as they were', async () => {
    await s.enter('text2voice-text', 'kept words', true);
    await s.enter('text2voice-character', 'ghost');
    const go = s.hold('getSceneData');
    await s.open(Text2VoiceGeneratorPanel);
    await s.enter('text2voice-pace', '4');
    await go();
    const all = (): string[] => ['text2voice-text', 'text2voice-character', 'text2voice-pace'].map((id) => s.value(id));
    expect(all()).toEqual(['kept words', 'ghost', '4']);
    await s.open(Text2VoiceGeneratorPanel);
    expect(all()).toEqual(['kept words', 'ghost', '4']);
  });

  it('every control is in the next run and there again after the project is opened again', async () => {
    const chosen: Array<[string, string, Partial<Run>]> = [
      ['text2voice-harmony', 'drone', { harmony: 'drone' }],
      ['text2voice-delivery', 'tagteam', { delivery: 'tagteam' }],
      ['text2voice-character', 'ghost', { character: 'ghost' }],
      ['text2voice-voice-count', '2', { voiceCount: 2 }],
      ['text2voice-pace', '4', { notesPerBeat: 4 }],
      ['text2voice-tts-voice', 'Vicki', { ttsVoice: 'Vicki' }],
      ['text2voice-rhyme', 'AABB', { rhymeScheme: 'AABB' }],
    ];
    // Opened again after each one: the next control would store this one too.
    for (const [control, value] of chosen) {
      await s.enter(control, value);
      await s.open(Text2VoiceGeneratorPanel);
      expect([control, s.value(control)]).toEqual([control, value]);
    }
    await s.enter('text2voice-topic', 'harbours', true);
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-topic')).toBe('harbours');
    await sing();
    expect(last()).toMatchObject(Object.assign({}, ...chosen.map((c) => c[2])) as object);
  });

  it('a style sets four controls together; changing one of them by hand shows Custom', async () => {
    await s.enter('text2voice-style', 'ballad');
    expect(['harmony', 'delivery', 'character', 'pace'].map((c) => s.value(`text2voice-${c}`))).toEqual(['unison', 'unison', 'natural', '1']);
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-style')).toBe('ballad');
    await s.enter('text2voice-pace', '4');
    expect(s.value('text2voice-style')).toBe('');
    expect(s.at('text2voice-style').textContent).toContain('Custom');
    await sing();
    expect(last()).toMatchObject({ harmony: 'unison', character: 'natural', notesPerBeat: 4 });
  });

  it('realism is kept, moved with the mouse or with the arrow keys', async () => {
    const mouse = async (value: string): Promise<void> => {
      await s.enter('text2voice-realism', value);
      s.at('text2voice-realism').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await s.settle();
    };
    await mouse('0.2');
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-realism')).toBe('0.2');
    await s.enter('text2voice-realism', '0.9');
    await s.key('text2voice-realism', 'ArrowRight');
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-realism')).toBe('0.9');
  });

  it('singing a track of the scene: its harmony is one that can be made for a given melody', async () => {
    await s.enter('text2voice-melody-source', 'lead-synth');
    await s.open(Text2VoiceGeneratorPanel);
    expect(s.value('text2voice-melody-source')).toBe('lead-synth');
    await s.enter('text2voice-melody-source', '');
    await s.enter('text2voice-harmony', 'choral');
    await s.enter('text2voice-melody-source', 'lead-synth');
    expect(next()).toContain('read the track');
    await expect(s.enter('text2voice-harmony', 'choral')).rejects.toThrow('cannot be chosen');
    expect(s.value('text2voice-harmony')).toBe('unison'); // the box started at choral, which is not sung any more
    await sing();
    expect(last()).toMatchObject({ melodySource: 'imported', importedTrackDbId: 'lead-synth', harmony: 'unison' });
    await s.enter('text2voice-melody-source', '');
    await s.press('text2voice-generate');
    expect(last().melodySource).toBe('composed');
  });

  it('M and S are for all voices', async () => {
    await sing();
    const other = s.put('drums');
    s.tracks.find((t) => t.id === other.id)!.notes = [{ pitch: 36, startBeat: 0, durationBeats: 1 }];
    await s.press(s.all('button[title="Solo group"]')[0]);
    expect(s.heard()).toHaveLength(3);
    expect(s.heard()).not.toContain('drums');
    await s.press(s.all('button[title="Solo group"]')[0]);
    await s.press(s.all('button[title="Mute group"]')[0]);
    expect(s.heard()).toEqual(['drums']);
  });
});

describe('what the next run will do', () => {
  it('is said before you press: new music, new words, or only the voices', async () => {
    expect(next()).toContain('new music + new words');
    await sing();
    expect(next()).toContain('re-render voices only');
    expect(s.text()).toContain('melody kept');
    await s.enter('text2voice-text', 'other words now');
    expect(next()).toContain('keep melody · new words');
  });

  it('follows the scene: with another tempo or length the music is written again', async () => {
    await sing();
    expect(next()).toContain('re-render voices only');
    s.bpm = 90;
    await s.sceneChanged(Text2VoiceGeneratorPanel);
    expect(next()).toContain('new music + new words');
    expect(s.text()).not.toContain('melody kept');
  });

  it('♪ New music asks only when there is music to lose', async () => {
    await s.enter('text2voice-text', 'first');
    await s.press('text2voice-new-melody');
    expect(last()).toMatchObject({ text: 'first', newMusic: true });
    await s.press('text2voice-new-melody');
    expect(s.text()).toContain('Replace the music?');
    await s.press('text2voice-group-regenerate-confirm-db-1-cancel');
    expect(mockRuns).toHaveLength(1);
    await s.press('text2voice-new-melody');
    await s.press('text2voice-group-regenerate-confirm-db-1-confirm');
    expect(mockRuns).toHaveLength(2);
    expect(last().newMusic).toBe(true);
  });
});

describe('voices from outside', () => {
  it('are installed, chosen and removed; a failed install says why', async () => {
    await s.press('text2voice-voice-manager-toggle');
    await s.press('text2voice-install-amy');
    expect(s.toasts.join()).toContain('Amy installed');
    await s.enter('text2voice-tts-voice', 'piper:Amy');
    await sing();
    expect(last().ttsVoice).toBe('piper:Amy');
    await s.press('text2voice-uninstall-amy');
    expect(s.at('text2voice-tts-voice').textContent).toContain('piper:Amy (not installed');
    expect(s.at('text2voice-install-broken').textContent).toBe('Retry');
    await s.press('text2voice-install-broken');
    expect(s.toasts.join()).toContain('Broken install failed: no network');
  });

  it('a download shows how far it is until it is done', async () => {
    models[0].state = 'downloading';
    models[0].progressPct = 40;
    await s.open(Text2VoiceGeneratorPanel);
    await s.press('text2voice-voice-manager-toggle');
    expect(s.at('text2voice-voice-manager').textContent).toContain('40%');
    models[0].progressPct = 80;
    await s.wait(1600);
    expect(s.at('text2voice-voice-manager').textContent).toContain('80%');
  });
});

describe('the song', () => {
  beforeEach(async () => {
    await s.close();
    song = createSongLyricsTestHost({
      pluginId: TEXT2VOICE_PLUGIN_ID, outline, ownedTrackDbIds: ['db-1'],
      doc: null,
    });
    await start({
      ...(song.host as object),
      getArrangementOutline: async () => outline,
      listSceneFamilyTracks: async () => [{ dbId: 'db-1', name: 'voice' }],
      listSceneAudioTracks: async () => [],
    });
  });

  it('Song view shows the sections, saves the box into this scene\'s section, and gives the scene its own words back', async () => {
    await s.enter('text2voice-text', 'only this scene', true);
    await s.press('text2voice-view-song');
    expect(s.at('text2voice-song-row-i1').textContent).toContain('this scene');
    expect(s.at('text2voice-song-row-i2').textContent).toContain('8 bars');
    await s.enter('text2voice-text', 'line one\nline two', true);
    expect(s.at('text2voice-song-row-i1').textContent).toContain('line one / line two');
    expect(s.all('[data-testid="text2voice-song-status"]')).toEqual([]);
    await s.press('text2voice-generate');
    expect(last()).toMatchObject({ view: 'song', text: 'line one\nline two' });
    await s.press('text2voice-view-scene');
    expect(s.value('text2voice-text')).toBe('only this scene');
    await s.press('text2voice-view-song');
    expect(s.value('text2voice-text')).toBe('line one\nline two');
  });

  it('words changed elsewhere appear in the box', async () => {
    await s.press('text2voice-view-song');
    await (song.host as { setSectionLyrics(id: string, v: unknown): Promise<unknown> }).setSectionLyrics('i1', { lines: ['from the lyrics tab'] });
    await s.settle();
    expect(s.value('text2voice-text')).toBe('from the lyrics tab');
  });

  it('✍ writes the whole song', async () => {
    await s.press('text2voice-view-song');
    await s.enter('text2voice-topic', 'a ferry');
    await s.press('text2voice-new-words');
    expect(last()).toMatchObject({ topic: 'a ferry', newWords: { write: true, song: true } });
  });
});

it('Song view without songs in the app says so', async () => {
  await s.press('text2voice-view-song');
  expect(s.at('text2voice-song-status').textContent).toContain('keeps no song lyrics yet');
});

describe('taking it away', () => {
  it('one voice: only that one goes, and the next run does not bring it back', async () => {
    await sing();
    await s.press(inRow(2, 'sdk-delete-button'));
    await confirmRow();
    expect(s.tracks.map((t) => t.dbId)).toEqual(['db-1', 'db-2']);
    expect(s.value('text2voice-voice-count')).toBe('2');
    await s.press('text2voice-generate');
    expect(s.tracks).toHaveLength(2);
  });

  it('the first voice carries the words, so its ✕ asks for the whole reading', async () => {
    await sing();
    await s.press(inRow(0, 'sdk-delete-button'));
    expect(s.text()).toContain('Delete reading?');
    expect(s.text()).toContain('Removes all 3 voice tracks and the text.');
    await confirmRow();
    expect(s.tracks).toEqual([]);
    expect(Object.keys(s.data).filter((k) => k.startsWith('track:'))).toEqual([]);
  });

  it('✕ in the header asks too; Cancel keeps it', async () => {
    await sing();
    await s.press(s.all('button[title="Delete reading"]')[0]);
    await s.press('text:Cancel');
    expect(s.tracks).toHaveLength(3);
    await s.press(s.all('button[title="Delete reading"]')[0]);
    await s.press('text:Delete');
    expect(s.tracks).toEqual([]);
  });
});

it('the arrow folds the words and voices away and keeps the controls', async () => {
  await sing();
  await s.press('sdk-group-collapse');
  expect(s.all('[data-testid="text2voice-text"], [data-testid="sdk-track-row"]')).toEqual([]);
  expect(s.at('text2voice-generate')).toBeTruthy();
});
