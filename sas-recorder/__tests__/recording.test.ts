/** The whole Recorder panel on a small studio with a deck and an input: what is recorded, heard, kept and said. */
import type { ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import Plugin from '../index';
import { takeWaiting } from '../waitingTakes';

type Listener = (event: never) => void;

class RecordingStudio extends GeneratorStudio {
  /** The file that is listened to, and how long every take is. */
  listened: string | null = null;
  /** Mutes and solos so far: each is a step in the Undo history. */
  changes = 0;
  takeSeconds = 60;
  playing = false;
  deckScene: string | null = null;
  recording = false;
  /** Takes the input gives when a recording is stopped. */
  gives = 1;
  input: { id: string; label: string } | null = { id: 'mic', label: 'Mic' };
  offsets: Record<string, number> = {};
  files: Record<string, string> = {};
  clipped = false;
  metronome: { enabled: boolean; supported: boolean; reason?: string } = { enabled: false, supported: true };
  /** The engine has the input open, and how often its level was asked for. */
  inputOpen = true;
  levelAsked = 0;
  private listeners: Record<string, Set<Listener>> = {};
  private taken = 0;

  constructor() {
    super(() => ({}));
    const on = (name: string) => (listener: Listener) => {
      (this.listeners[name] ??= new Set()).add(listener);
      return () => void this.listeners[name].delete(listener);
    };
    const track = (id: string) => this.tracks.find((t) => t.id === id)!;
    this.more({
      getRecordingTargetInfo: async () => ({
        sceneId: this.scene, engineSampleRate: 48000, bpm: 120, bars: this.scene === 'verse' ? 4 : 8, timeSignature: '4/4', isRenderLocked: false,
        canRecordSamplePerfect: true,
      }),
      getCurrentInputDevice: async () => this.input,
      onInputDeviceChange: on('input'), onDeckStateChanged: on('deck'), onAllDecksStopped: on('all'), onDeckBoundary: on('boundary'),
      onRecordingChunkFinalized: on('chunk'),
      onTrackStateChange: (listener: (id: string, state: object) => void) => on('track')(((e: { id: string }) => listener(e.id, e)) as Listener),
      deckPlay: async (_deck: string, scene: string) => { this.deckScene = scene; this.playing = true; this.tell('deck', { deckId: 'loop-a', property: 'playing', value: true }); },
      deckStop: async () => { this.playing = false; this.tell('deck', { deckId: 'loop-a', property: 'playing', value: false }); },
      previewSample: async (file: string) => { this.listened = file; },
      stopPreview: async () => { this.listened = null; },
      getAudioFileInfo: async () => ({ durationSeconds: this.takeSeconds, sampleRate: 48000, channels: 1 }),
      startTrackRecording: async () => { this.recording = true; },
      markRecordingChunkBoundary: async () => { this.take(1000); },
      stopTrackRecording: async () => { this.recording = false; if (this.gives) this.take(-1); },
      getRecordingLatencyOffsetSamples: async () => 480,
      getRecordingInputLevel: async () => { this.levelAsked++; return { active: this.inputOpen, peakDb: -12, clipped: this.clipped }; },
      clearRecordingInputClipIndicator: async () => { this.clipped = false; },
      getMetronome: async () => ({ ...this.metronome }),
      setMetronome: async (enabled: boolean) => {
        if (!this.metronome.supported) throw new Error(this.metronome.reason ?? 'This audio engine has no metronome.');
        this.metronome = { ...this.metronome, enabled };
        this.tell('metronome', {});
        return { ...this.metronome };
      },
      onMetronomeChange: on('metronome'),
      setTrackMute: async (id: string, muted: boolean) => { track(id).muted = muted; this.state(id); },
      setTrackSolo: async (id: string, solo: boolean) => { track(id).solo = solo; this.state(id); },
      writeAudioClip: async (id: string, file: string) => { this.files[id] = file; track(id).notes = [{ pitch: 60, startBeat: 0, durationBeats: 1 }]; },
      setAudioOffsetSamples: async (id: string, samples: number) => { this.offsets[id] = samples; },
      getAudioOffsetSamples: async (id: string) => this.offsets[id] ?? 0,
      getPluginSampleTracks: async () => this.tracks.filter((t) => this.files[t.id] && this.home[t.id] === this.scene)
        .map((t) => ({ track: { id: t.id, dbId: t.dbId, name: t.name }, sample: { filePath: this.files[t.id] } })),
      createTrack: async ({ name }: { name: string }) => { const made = this.put(name); this.home[made.id] = this.scene; return made; },
    });
  }

  /** What the engine says about where a take lies. */
  lies: object = {};

  /** The scene each track was made in. */
  home: Record<string, string> = {};

  instead(name: string, method: (...args: never[]) => unknown): void { this.more({ [name]: method }); }

  private more(methods: Record<string, unknown>): void {
    const plain = this.host as Record<string, unknown>;
    (this as { host: unknown }).host = new Proxy(plain, {
      get: (all, name: string) => (name in methods && !this.refuse.has(name) ? methods[name] : all[name]),
    });
  }

  tell(what: string, event: object): void {
    for (const listener of [...(this.listeners[what] ?? [])]) listener(event as never);
  }

  private state(id: string): void {
    this.changes++;
    const t = this.tracks.find((one) => one.id === id)!;
    this.tell('track', { id, muted: t.muted, solo: t.solo, volume: 1, pan: 0 });
  }

  private take(closedAt: number): void {
    const n = this.taken++;
    this.tell('chunk', { chunkIndex: n, filePath: `/takes/${n}.wav`, sampleRate: 48000, boundaryHostTimeNs: closedAt, ...this.lies });
  }

  backing(): void {
    this.put('Drums');
    this.tracks[0].notes = [{ pitch: 36, startBeat: 0, durationBeats: 1 }];
  }

  async record(): Promise<void> {
    await this.press('recorder-record-button');
    await this.settle();
  }

  async stop(): Promise<void> {
    await this.press('recorder-stop-button');
    await this.wait(80);
    await this.settle();
  }

  takes(): string[] {
    return this.tracks.filter((t) => this.files[t.id]).map((t) => t.name);
  }

  said(): string {
    return this.all('[data-testid="recorder-error"]').map((e) => e.textContent).join();
  }
}

const Panel = new Plugin().getUIComponent() as ComponentType<never>;
let studio: RecordingStudio;

beforeEach(async () => {
  for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  studio = new RecordingStudio();
  studio.backing();
  await studio.open(Panel);
});
afterEach(async () => {
  // A recording that still runs would be kept for the next test's scene.
  if (studio.all('[data-testid="recorder-stop-button"]').length) await studio.stop();
  await studio.close();
  for (const scene of ['verse', 'chorus']) takeWaiting((studio.host as { getProjectId?(): string | null }).getProjectId?.() ?? null, scene);
  jest.restoreAllMocks();
});

const preview = (n = 0): HTMLElement => studio.all('[data-testid="recorder-take-preview"]')[n];

it('Record plays the scene, and Stop leaves one muted take per pass of the loop, earlier by the latency', async () => {
  await studio.record();
  expect([studio.playing, studio.recording, studio.deckScene]).toEqual([true, true, 'verse']);
  expect(studio.text()).toContain('Recording… 0:00');
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  expect([studio.playing, studio.recording]).toEqual([false, false]);
  expect(studio.takes()).toEqual(['Take 1 · chunk 1', 'Take 2 · chunk 2']);
  expect(studio.tracks.slice(1).map((t) => [t.muted, studio.offsets[t.id]])).toEqual([[true, -480], [true, -480]]);
  expect(studio.all('[data-testid="recorder-take-row"]')).toHaveLength(2);
  expect(studio.heard()).toEqual(['Drums']);
});

it('stopping the scene ends the recording and keeps the take', async () => {
  await studio.record();
  studio.playing = false;
  studio.tell('all', {});
  await studio.wait(80);
  await studio.settle();
  expect([studio.recording, studio.takes().length]).toEqual([false, 1]);
});

it('▶ plays the take alone, once, and changes nothing in the project: there is no step to undo', async () => {
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  const before = studio.changes;
  await (studio.host as { deckPlay(deck: string, scene: string): Promise<void> }).deckPlay('loop-a', 'verse');
  expect(preview(0).title).toMatch(/by itself.*its M/);
  await studio.press(preview(0));
  expect([studio.playing, studio.listened]).toEqual([false, '/takes/0.wav']);
  await studio.press(preview(1));
  expect([studio.listened, preview(0).textContent, preview(1).textContent]).toEqual(['/takes/1.wav', '▶', '■']);
  await studio.press(preview(1));
  expect([studio.listened, preview(1).textContent]).toEqual([null, '▶']);
  studio.takeSeconds = 0.1;
  await studio.press(preview(0));
  expect(preview(0).textContent).toBe('■');
  await studio.wait(150);
  await studio.settle();
  expect(preview(0).textContent).toBe('▶');
  expect(studio.changes).toBe(before);
});

it.each([
  ['the scene is played', async () => { await (studio.host as { deckPlay(deck: string, scene: string): Promise<void> }).deckPlay('loop-a', 'verse'); }],
  ['the panel closes', async () => { await studio.close(); }],
  ['Record is pressed', async () => { await studio.press('recorder-record-button'); }],
  ['another scene is opened', async () => { studio.scene = 'chorus'; await studio.sceneChanged(Panel); }],
])('a take that is listened to stops when %s', async (_when, end) => {
  await studio.record();
  await studio.stop();
  await studio.press(preview());
  expect(studio.listened).toBe('/takes/0.wav');
  await end();
  await studio.settle();
  expect([studio.listened, studio.heard()]).toEqual([null, ['Drums']]);
});

it('while a recording runs, no take can be played into it', async () => {
  await studio.record();
  await studio.stop();
  await studio.record();
  expect((preview() as HTMLButtonElement).disabled).toBe(true);
  await studio.stop();
  expect((preview() as HTMLButtonElement).disabled).toBe(false);
});

it('a take that cannot be played says so', async () => {
  await studio.record();
  await studio.stop();
  studio.refuse.add('previewSample');
  await studio.press(preview());
  expect([studio.heard(), preview().textContent, studio.said()]).toEqual([['Drums'], '▶', 'This take could not be played.']);
});

it('a recording that does not start says why, and can be tried again', async () => {
  studio.refuse.add('startTrackRecording');
  await studio.press('recorder-record-button');
  expect(studio.said()).toBe('Recording did not work: startTrackRecording refused');
  studio.refuse.clear();
  await studio.record();
  expect([studio.recording, studio.said()]).toEqual([true, '']);
});

it('every write of a recording is in one Undo step, with a take that is refused, and the next recording has its own', async () => {
  const wrote: string[] = [];
  let step = 0, steps = 0;
  const host = studio.host as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['createTrack', 'setTrackMute', 'writeAudioClip', 'setAudioOffsetSamples', 'deleteTrack']) {
    const plain = host[name];
    studio.instead(name, async (...args: never[]) => {
      wrote.push(`${step} ${name}`);
      if (name === 'writeAudioClip' && wrote.filter((w) => w.endsWith(name)).length === 2) throw new Error('refused');
      return plain(...args);
    });
  }
  studio.instead('asOneUndoStep', () => {
    const mine = ++steps, inner = studio.host as Record<string, (...args: unknown[]) => unknown>;
    return new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => { step = mine; try { return inner[name](...args); } finally { step = 0; } } });
  });
  await studio.open(Panel);
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  await studio.record();
  await studio.stop();
  const take = ['createTrack', 'setTrackMute', 'writeAudioClip', 'setAudioOffsetSamples'];
  expect(wrote).toEqual([
    ...take.map((w) => `1 ${w}`), '1 createTrack', '1 setTrackMute', '1 writeAudioClip', '1 deleteTrack', ...take.map((w) => `2 ${w}`),
  ]);
});

it('says so when nothing was recorded, or a take could not be put into the scene', async () => {
  studio.gives = 0;
  await studio.record();
  await studio.stop();
  expect(studio.said()).toBe('Nothing was recorded: no sound came from the input.');
  studio.gives = 1;
  await studio.record();
  expect(studio.said()).toBe('');
  studio.refuse.add('writeAudioClip');
  await studio.stop();
  expect(studio.said()).toBe('writeAudioClip refused');
});

it('says so when a take is in the scene but its start could not be moved', async () => {
  studio.refuse.add('setAudioOffsetSamples');
  await studio.record();
  await studio.stop();
  expect(studio.takes()).toHaveLength(1);
  expect(studio.offsets).toEqual({});
  expect(studio.said()).toBe('Take 1 · chunk 1 is in the scene, but not lined up with the music: its start could not be moved.');
});

it('a deleted take is gone, and its number is not given to the next one', async () => {
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  await studio.press(studio.all('[data-testid="sdk-delete-button"]')[0]);
  await studio.press(studio.all('button').filter((b) => /^Delete/.test(b.textContent ?? '')).pop()!);
  expect(studio.takes()).toEqual(['Take 2 · chunk 2']);
  await studio.record();
  await studio.stop();
  expect(studio.takes()).toEqual(['Take 2 · chunk 2', 'Take 3 · chunk 1']);
});

it('a recording is added to the scene it was made in, though another one was opened meanwhile', async () => {
  await studio.record();
  studio.scene = 'chorus';
  await studio.sceneChanged(Panel);
  await studio.wait(80);
  expect([studio.recording, studio.takes()]).toEqual([false, []]);
  expect(studio.toasts.slice(-1)[0]).toMatch(/^Your recording is kept/);
  studio.scene = 'verse';
  await studio.sceneChanged(Panel);
  await studio.settle();
  expect([studio.takes(), studio.said()]).toEqual([['Take 1 · chunk 1'], '']);
  expect(studio.all('[data-testid="recorder-take-row"]')).toHaveLength(1);
  expect(Object.values(studio.home)).toEqual(['verse']);
  expect(studio.toasts.slice(-1)[0]).toMatch(/^Your recording was added/);
});

it('a recording outlives a panel that is closed: its takes are added once, when the panel is open in their scene', async () => {
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.close();
  await studio.wait(80);
  expect([studio.recording, studio.takes()]).toEqual([false, []]);
  studio.scene = 'chorus';
  await studio.open(Panel);
  await studio.settle();
  expect(studio.takes()).toEqual([]);
  studio.scene = 'verse';
  await studio.sceneChanged(Panel);
  await studio.settle();
  expect(studio.takes()).toEqual(['Take 1 · chunk 1', 'Take 2 · chunk 2']);
  expect(studio.tracks.slice(1).map((t) => [t.muted, studio.home[t.id]])).toEqual([[true, 'verse'], [true, 'verse']]);
  // By the names they were finished under: Web keeps a take until a clip is made from that very name.
  expect(Object.values(studio.files)).toEqual(['/takes/0.wav', '/takes/1.wav']);
  await studio.close();
  await studio.open(Panel);
  await studio.settle();
  expect(studio.takes()).toHaveLength(2);
});

it.each([['the first', 1], ['every', 2]])('a Recorder switched off while its takes are placed, %s one refused: all are added once when it is on again', async (_, refusals) => {
  const make = (studio.host as { createTrack(o: object): Promise<unknown> }).createTrack;
  let off = true, refused = 0;
  studio.instead('createTrack', async (options: object) => {
    if (!off) return make(options);
    // The host is gone first, and the panel a moment later.
    if (++refused === refusals && refusals === 1) await studio.close();
    throw new Error('no host');
  });
  await studio.open(Panel);
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  await studio.close();
  expect([refused, studio.takes()]).toEqual([refusals, []]);
  off = false;
  await studio.open(Panel);
  await studio.settle();
  expect(studio.takes()).toEqual(['Take 1 · chunk 1', 'Take 2 · chunk 2']);
});

it('a take whose placing was not answered may be on its track, so it does not come a second time', async () => {
  studio.instead('createTrack', async () => { throw Object.assign(new Error('no answer'), { code: 'TIMEOUT' }); });
  await studio.open(Panel);
  await studio.record();
  await studio.stop();
  await studio.close();
  expect(takeWaiting((studio.host as { getProjectId?(): string | null }).getProjectId?.() ?? null, 'verse')).toEqual([]);
});

it('a take that is refused in an open panel does not come later by itself', async () => {
  studio.refuse.add('createTrack');
  await studio.record();
  await studio.stop();
  await studio.wait(1100);
  studio.refuse.delete('createTrack');
  await studio.close();
  await studio.open(Panel);
  await studio.settle();
  expect(studio.takes()).toEqual([]);
});

it('takes finished before a Stop that is refused are kept', async () => {
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  studio.refuse.add('stopTrackRecording');
  await studio.stop();
  expect([studio.takes(), studio.said()]).toEqual([['Take 1 · chunk 1'], 'Recording did not work: stopTrackRecording refused']);
});

it('a scene that is left while its takes are placed gets the others when it is open again', async () => {
  const make = (studio.host as { createTrack(o: object): Promise<unknown> }).createTrack;
  let made = 0;
  studio.instead('createTrack', async (options: object) => {
    const track = await make(options);
    if (++made === 1) studio.scene = 'chorus';
    return track;
  });
  await studio.open(Panel);
  await studio.record();
  studio.tell('boundary', { boundaryHostTimeNs: 5 });
  await studio.stop();
  await studio.sceneChanged(Panel);
  expect(studio.takes()).toHaveLength(1);
  studio.scene = 'verse';
  await studio.sceneChanged(Panel);
  await studio.settle();
  expect(studio.takes()).toEqual(['Take 1 · chunk 1', 'Take 2 · chunk 2']);
  expect(Object.values(studio.home)).toEqual(['verse', 'verse']);
});

it('the mute and solo buttons of a take do what they say, and go back when the engine refuses', async () => {
  await studio.record();
  await studio.stop();
  const button = (name: string): HTMLElement => studio.at(`sdk-${name}-button`);
  await studio.press(button('mute'));
  expect(studio.heard()).toEqual(['Drums', 'Take 1 · chunk 1']);
  await studio.press(button('solo'));
  expect(studio.heard()).toEqual(['Take 1 · chunk 1']);
  studio.refuse.add('setTrackSolo');
  await studio.press(button('solo'));
  expect(button('solo').title).toBe('Unsolo track');
});

it('without an input it says so and opens the audio settings; once one is chosen, Record is there', async () => {
  await studio.close();
  studio.input = null;
  await studio.open(Panel);
  const asked: unknown[] = [];
  const listen = (e: Event): void => void asked.push((e as CustomEvent).detail);
  window.addEventListener('openSettings', listen);
  await studio.press('recorder-open-audio-settings');
  window.removeEventListener('openSettings', listen);
  expect([asked, studio.all('[data-testid="recorder-record-button"]')]).toEqual([[{ section: 'Audio In / Out' }], []]);
  studio.input = { id: 'mic', label: 'Mic' };
  studio.tell('input', {});
  await studio.settle();
  expect(studio.at('recorder-input-readout').textContent).toBe('Input: Mic');
  studio.at('recorder-record-button');
});

describe('Enable Click inside the Recorder panel', () => {
  it('starts off, toggles the host metronome on and off, and follows external metronome changes', async () => {
    const click = (): HTMLButtonElement => studio.at('recorder-click-toggle') as HTMLButtonElement;
    expect(click().textContent).toContain('Enable Click');
    expect([click().getAttribute('aria-pressed'), click().getAttribute('data-supported'), click().disabled]).toEqual(['false', 'true', false]);

    await studio.press(click());
    await studio.settle();
    expect([studio.metronome.enabled, click().getAttribute('aria-pressed')]).toEqual([true, 'true']);

    await studio.press(click());
    await studio.settle();
    expect([studio.metronome.enabled, click().getAttribute('aria-pressed')]).toEqual([false, 'false']);

    studio.metronome = { enabled: true, supported: true };
    studio.tell('metronome', {});
    await studio.settle();
    expect(click().getAttribute('aria-pressed')).toBe('true');
  });

  it('is disabled and explains why when the audio engine has no metronome', async () => {
    await studio.close();
    studio.metronome = {
      enabled: false,
      supported: false,
      reason: 'This version of the audio engine has no metronome yet.',
    };
    await studio.open(Panel);
    await studio.settle();
    const click = studio.at('recorder-click-toggle') as HTMLButtonElement;
    expect([click.disabled, click.getAttribute('aria-pressed'), click.getAttribute('data-supported')]).toEqual([true, 'false', 'false']);
    expect(click.title).toContain('no metronome');
  });
});

describe('the input level', () => {
  /** What the browser says of an element that is drawn, closed away or drawn again. */
  let onScreen: ((shown: boolean) => void) | null = null;
  let hidden: jest.SpyInstance;
  const asked = async (ms = 400): Promise<number> => { const before = studio.levelAsked; await studio.wait(ms); return studio.levelAsked - before; };
  const show = async (shown: boolean): Promise<void> => { onScreen!(shown); await studio.settle(); };

  beforeEach(async () => {
    (globalThis as Record<string, unknown>).IntersectionObserver = class {
      constructor(tell: (entries: { isIntersecting: boolean }[]) => void) { onScreen = (isIntersecting) => tell([{ isIntersecting }]); }
      observe(): void { onScreen!(true); }
      disconnect(): void { onScreen = null; }
    };
    hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await studio.open(Panel);
  });
  afterEach(() => { delete (globalThis as Record<string, unknown>).IntersectionObserver; });

  it('is asked for while the meter is on the screen, and not in a closed panel', async () => {
    expect(await asked()).toBeGreaterThan(4);
    await show(false);
    expect(await asked()).toBeLessThanOrEqual(1);
    await show(true);
    expect(await asked()).toBeGreaterThan(4);
  });

  it('is not asked for while the window is hidden', async () => {
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await studio.settle();
    expect(await asked()).toBeLessThanOrEqual(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await studio.settle();
    expect(await asked()).toBeGreaterThan(4);
  });

  it('is asked for twice a second while the input is closed', async () => {
    studio.inputOpen = false;
    await studio.wait(100);
    const often = await asked(1100);
    expect(often).toBeGreaterThanOrEqual(1);
    expect(often).toBeLessThanOrEqual(3);
  });
});

describe('Record on a host that can open the input first', () => {
  const OPEN = async (): Promise<object> => ({ active: true });
  /** What the panel asked for, in order. */
  let did: string[];
  const noted = async (name: string, word: string): Promise<void> => {
    const method = (studio.host as Record<string, (...args: never[]) => Promise<unknown>>)[name];
    studio.instead(name, (...args) => { did.push(word); return method(...args); });
  };
  async function host(prepare?: () => Promise<object>): Promise<void> {
    did = [];
    await noted('deckPlay', 'scene');
    await noted('startTrackRecording', 'take');
    if (prepare) {
      const { stopTrackRecording } = studio.host as Record<string, () => Promise<unknown>>;
      studio.instead('stopTrackRecording', async () => {
        if (studio.recording) return stopTrackRecording();
        did.push('given back');
        return { finalChunkPath: '', durationMs: 0 };
      });
      studio.instead('prepareTrackRecording', () => { did.push('input'); return prepare(); });
    }
    await studio.sceneChanged(Panel);
  }
  /** The input opens when the test says so. */
  function slowly(): { prepare: () => Promise<object>; open: () => Promise<void> } {
    let go: (answer: object) => void = () => undefined;
    return { prepare: () => new Promise((done) => { go = done; }), open: async () => { go({ active: true }); await studio.settle(); } };
  }

  it('the input, then the scene, then the take; an older host has the scene, then the take', async () => {
    await host(OPEN);
    await studio.record();
    expect([did, studio.recording, studio.said()]).toEqual([['input', 'scene', 'take'], true, '']);
    await studio.stop();
    expect(studio.takes()).toHaveLength(1);

    await studio.close();
    studio = new RecordingStudio();
    await studio.open(Panel);
    await host();
    await studio.record();
    expect([did, studio.recording]).toEqual([['scene', 'take'], true]);
  });

  it('says that the input opens, plays nothing until it is open, and a second press is none', async () => {
    const { prepare, open } = slowly();
    await host(prepare);
    await studio.press('recorder-record-button');
    expect([studio.at('recorder-status').textContent, studio.playing]).toEqual(['Opening the input…', false]);
    await studio.press('recorder-record-button');
    expect(did).toEqual(['input']);
    await open();
    expect([did, studio.recording]).toEqual([['input', 'scene', 'take'], true]);
  });

  it('an input that does not open: its reason is shown and nothing plays; the next press tries again', async () => {
    let answer: object = { active: false, reason: 'Another app is using the microphone.' };
    await host(async () => answer);
    await studio.record();
    expect([did, studio.playing, studio.said()]).toEqual([['input'], false, 'Recording did not work: Another app is using the microphone.']);
    studio.refuse.add('prepareTrackRecording');
    await studio.record();
    expect([studio.playing, studio.said()]).toEqual([false, 'Recording did not work: prepareTrackRecording refused']);
    studio.refuse.clear();
    answer = { active: true };
    await studio.record();
    expect([studio.recording, studio.said()]).toEqual([true, '']);
  });

  it('a scene that does not start: the input is given back, there is no take, and the panel says why', async () => {
    await host(OPEN);
    studio.instead('deckPlay', async () => { did.push('scene'); return { success: false, error: 'The engine is busy.' }; });
    await studio.sceneChanged(Panel);
    await studio.record();
    expect([did, studio.recording, studio.said()]).toEqual([['input', 'scene', 'given back'], false, 'Recording did not work: the scene did not start. The engine is busy.']);
  });

  describe('whose takes say where the scene began in them', () => {
    const FIRST = async (): Promise<object> => ({ active: true, takeFirst: true });

    it('the input, then the take, then the scene; the take lies where the scene began, less the delay of the input', async () => {
      await host(FIRST);
      studio.lies = { deckStart: { chunkFrame: 7_000, deckPositionFrames: 0 } };
      await studio.record();
      expect([did, studio.recording, studio.said()]).toEqual([['input', 'take', 'scene'], true, '']);
      await studio.stop();
      expect([studio.takes().length, Object.values(studio.offsets), studio.said()]).toEqual([1, [-7_000 - 480], '']);
    });

    it('a take that does not say it is kept, and the panel says that it is not lined up', async () => {
      await host(FIRST);
      await studio.record();
      await studio.stop();
      expect([studio.takes().length, studio.said()]).toEqual([1, expect.stringContaining('not lined up with the music')]);
    });

    it('a scene that does not start: the recording ends, and there is no take', async () => {
      await host(FIRST);
      studio.instead('deckPlay', async () => { did.push('scene'); return { success: false, error: 'The engine is busy.' }; });
      await studio.sceneChanged(Panel);
      await studio.record();
      expect([did, studio.recording, studio.takes(), studio.said()]).toEqual([['input', 'take', 'scene'], false, [], 'Recording did not work: the scene did not start. The engine is busy.']);
      expect(studio.all('[data-testid="recorder-record-button"]')).toHaveLength(1);
    });

    it('Stop while the scene is still starting: the scene does not play on alone', async () => {
      await host(FIRST);
      let go: () => void = () => undefined;
      const play = (studio.host as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>).deckPlay;
      studio.instead('deckPlay', async (...args: never[]) => { await new Promise<void>((done) => { go = done; }); return play(...args); });
      await studio.sceneChanged(Panel);
      await studio.press('recorder-record-button');
      await studio.settle();
      await studio.stop();
      go();
      await studio.settle();
      expect([studio.playing, studio.recording]).toEqual([false, false]);
    });

    it('a recording that is refused, or whose scene is left while it starts: nothing plays', async () => {
      await host(FIRST);
      studio.refuse.add('startTrackRecording');
      await studio.record();
      expect([studio.playing, studio.recording]).toEqual([false, false]);
      studio.refuse.clear();

      let go: () => void = () => undefined;
      studio.instead('startTrackRecording', () => new Promise<void>((done) => { go = () => { studio.recording = true; done(); }; }));
      await studio.sceneChanged(Panel);
      await studio.press('recorder-record-button');
      await studio.settle();
      studio.scene = 'chorus';
      await studio.sceneChanged(Panel);
      go();
      await studio.wait(80);
      await studio.settle();
      expect([did.includes('scene'), studio.playing]).toEqual([false, false]);
    });
  });

  it('another scene is opened, or the panel is closed, before the input is open: it is given back and nothing plays', async () => {
    const { prepare, open } = slowly();
    await host(prepare);
    await studio.press('recorder-record-button');
    studio.scene = 'chorus';
    await studio.sceneChanged(Panel);
    await open();
    expect([did, studio.playing, studio.said()]).toEqual([['input', 'given back'], false, '']);

    did.length = 0;
    await studio.press('recorder-record-button');
    await studio.close();
    await open();
    expect([did, studio.playing]).toEqual([['input', 'given back'], false]);
  });
});
