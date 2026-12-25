/**
 * Vocal synth service — guard rails and the awkward parsing.
 *
 * The two subprocess stages are covered elsewhere: `sas-audio-tool`'s own
 * smoke + pitch suites verify the `vox` command, and speech synthesis is the
 * operating system's. What is tested here is the code that sits between them
 * and is easy to get quietly wrong: the voice-roster parser (names contain
 * spaces and nested parentheses), the request validation, and the
 * speak-once-per-unique-syllable cache that keeps a sung phrase from forking
 * one process per repeated syllable.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * S-147: one test points the service's os.tmpdir() at a private dir (jest gives each file its own
 * process.env copy, so a TMPDIR change never reaches the real os module). Everything else, and
 * every other test, sees the real tmpdir.
 */
let mockTmpRedirect: string | null = null;
jest.mock('os', () => {
  const actual = jest.requireActual<typeof import('os')>('os');
  return { ...actual, tmpdir: (): string => mockTmpRedirect ?? actual.tmpdir() };
});

/** The voice engine is a program that Studio starts. Here nothing starts: what it was asked is kept, and it says a short sound. */
const mockEngineAsked: Array<{ program: string; args: string[] }> = [];
jest.mock('child_process', () => {
  const actual = jest.requireActual<typeof import('child_process')>('child_process');
  const { EventEmitter } = jest.requireActual<typeof import('events')>('events');
  return {
    ...actual,
    spawn: (program: string, args: string[], options: object) => {
      if (!program.includes('sherpa-onnx-offline-tts')) return actual.spawn(program, args, options);
      mockEngineAsked.push({ program, args });
      const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, kill: () => true });
      const out = args.find((a) => a.startsWith('--output-filename='))!.slice('--output-filename='.length);
      void new FakeBackend().speak('', out).then(() => child.emit('close', 0));
      return child;
    },
  };
});

import {
  __setBackendForTests,
  buildVoxSpec,
  listSystemVoices,
  parseSayVoices,
  planSynthUnits,
  renderVocalLine,
  VocalSynthError,
  type RenderVocalLineRequest,
  type TtsBackend,
  type VocalSyllableSpec,
} from '../vocal-synth-service';

/** Real `say -v '?'` output, including the names that break naive splitting. */
const SAY_ROSTER = [
  'Albert              en_US    # Hello! My name is Albert.',
  'Bad News            en_US    # Hello! My name is Bad News.',
  'Eddy (English (UK)) en_GB    # Hello! My name is Eddy.',
  'Alice               it_IT    # Ciao! Mi chiamo Alice.',
  'Carmit              he_IL    # שלום, שמי כרמית.',
  '',
  'not a voice line at all',
].join('\n');

class FakeBackend implements TtsBackend {
  readonly platform = 'test';
  readonly spoken: Array<{ text: string; voice?: string }> = [];
  constructor(private readonly voices = [{ name: 'Fake', locale: 'en_US' }]) {}

  async listVoices(): Promise<Array<{ name: string; locale?: string }>> {
    return this.voices;
  }

  async speak(text: string, outPath: string, voice?: string): Promise<void> {
    this.spoken.push({ text, voice });
    // A minimal but structurally valid 16-bit mono WAV, so the next stage gets
    // a real file rather than an empty one.
    const dataBytes = 2048;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(44100, 24);
    header.writeUInt32LE(88200, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataBytes, 40);
    fs.writeFileSync(outPath, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  }
}

class ThrowingBackend implements TtsBackend {
  readonly platform = 'test';
  async listVoices(): Promise<never> {
    throw new Error('speech subsystem unavailable');
  }
  async speak(): Promise<never> {
    throw new Error('speech subsystem unavailable');
  }
}

const syllable = (text: string, midi: number, startSec: number) => ({
  text,
  midi,
  startSec,
  durSec: 0.5,
});

function makeRequest(texts: string[]): RenderVocalLineRequest {
  return {
    syllables: texts.map((t, i) => syllable(t, 60 + (i % 5), i * 0.5)),
    durationSec: texts.length * 0.5 + 0.5,
  };
}

describe('parseSayVoices', () => {
  it('keeps voice names that contain spaces', () => {
    const voices = parseSayVoices(SAY_ROSTER);
    expect(voices.map((v) => v.name)).toContain('Bad News');
  });

  it('keeps voice names that contain nested parentheses', () => {
    const voices = parseSayVoices(SAY_ROSTER);
    expect(voices.map((v) => v.name)).toContain('Eddy (English (UK))');
  });

  it('captures the locale and ignores lines that are not voices', () => {
    const voices = parseSayVoices(SAY_ROSTER);
    expect(voices).toHaveLength(5);
    expect(voices.find((v) => v.name === 'Alice')?.locale).toBe('it_IT');
    expect(voices.some((v) => v.name.includes('not a voice'))).toBe(false);
  });

  it('handles non-latin sample text without dropping the row', () => {
    const voices = parseSayVoices(SAY_ROSTER);
    expect(voices.map((v) => v.name)).toContain('Carmit');
  });

  it('returns an empty roster for empty output rather than throwing', () => {
    expect(parseSayVoices('')).toEqual([]);
  });
});

describe('listSystemVoices', () => {
  afterEach(() => __setBackendForTests(undefined));

  it('returns the backend roster', async () => {
    __setBackendForTests(new FakeBackend([{ name: 'Zarvox', locale: 'en_US' }]));
    await expect(listSystemVoices()).resolves.toEqual([{ name: 'Zarvox', locale: 'en_US' }]);
  });

  it('degrades to an empty roster instead of failing the panel', async () => {
    // A broken speech subsystem should show "Default voice", not an error.
    __setBackendForTests(new ThrowingBackend());
    await expect(listSystemVoices()).resolves.toEqual([]);
  });

  it('is empty on a platform with no backend', async () => {
    __setBackendForTests(null);
    await expect(listSystemVoices()).resolves.toEqual([]);
  });
});

describe('the spec whitelist round-trips every request field', () => {
  // buildVoxSpec is the one silent-drop point in the chain: a field can
  // typecheck at every layer and simply never reach the binary. Pure function,
  // asserted directly — no processes, no mocks.
  it('every VocalSyllableSpec field reaches the binary spec', () => {
    const full: VocalSyllableSpec = {
      text: 'la',
      midi: 64,
      startSec: 0.25,
      durSec: 0.5,
      formantWarp: 1.2,
      breath: 0.3,
      jitter: 0.4,
      pitchMode: 'contour',
      contourDepth: 0.6,
      transposeSemitones: -5,
      timeMode: 'natural',
      gain: 1.5,
      reverse: true,
      kind: 'inhale',
      retuneMs: 60,
      scoopCents: 120,
      scoopMs: 140,
      legatoFromMidi: 62,
      driftCents: 8,
      vibrato: { rateHz: 5.0, depthCents: 45, onsetMs: 300, riseMs: 200, ampDepth: 0.1, phaseDeg: 90 },
      envelope: 'swell',
      breathiness: [0.4, 0.1],
      pitches: [{ midi: 64, durSec: 0.25 }, { midi: 67, durSec: 0.25 }],
      align: 'nucleus',
      singersFormant: 0.4,
      tilt: -0.2,
      word: 'lala',
      wordId: 3,
    };
    const spec = buildVoxSpec({ syllables: [full], durationSec: 2 }, [{ path: '/tmp/la.wav' }]);
    expect(spec.specVersion).toBeGreaterThanOrEqual(2);
    expect(spec.durationSec).toBe(2);
    const syl = spec.syllables[0];
    expect(syl.wav).toBe('/tmp/la.wav');
    for (const [key, want] of Object.entries({
      midi: 64,
      startSec: 0.25,
      durSec: 0.5,
      formantWarp: 1.2,
      breath: 0.3,
      jitter: 0.4,
      pitchMode: 'contour',
      contourDepth: 0.6,
      transposeSemitones: -5,
      timeMode: 'natural',
      gain: 1.5,
      reverse: true,
      kind: 'inhale',
      retuneMs: 60,
      scoopCents: 120,
      scoopMs: 140,
      legatoFromMidi: 62,
      driftCents: 8,
      envelope: 'swell',
      align: 'nucleus',
      singersFormant: 0.4,
      tilt: -0.2,
    })) {
      expect(syl[key]).toBe(want);
    }
    expect(syl.vibrato).toEqual({
      rateHz: 5.0, depthCents: 45, onsetMs: 300, riseMs: 200, ampDepth: 0.1, phaseDeg: 90,
    });
    expect(syl.breathiness).toEqual([0.4, 0.1]);
    expect(syl.pitches).toEqual([{ midi: 64, durSec: 0.25 }, { midi: 67, durSec: 0.25 }]);
  });

  it('a NEW request field cannot be forgotten silently', () => {
    // Structural guard: every key of a fully-populated request syllable other
    // than `text` (which becomes `wav`) must appear in the emitted spec. When
    // VocalSyllableSpec grows a field, populating it here is unavoidable —
    // and this assertion fails until the whitelist maps it.
    const full: Required<VocalSyllableSpec> = {
      text: 'la',
      midi: 64,
      startSec: 0.25,
      durSec: 0.5,
      formantWarp: 1.2,
      breath: 0.3,
      jitter: 0.4,
      pitchMode: 'contour',
      contourDepth: 0.6,
      transposeSemitones: -5,
      timeMode: 'natural',
      gain: 1.5,
      reverse: true,
      kind: 'inhale',
      retuneMs: 60,
      scoopCents: 120,
      scoopMs: 140,
      legatoFromMidi: 62,
      driftCents: 8,
      vibrato: { rateHz: 5.0, depthCents: 45, onsetMs: 300, riseMs: 200, ampDepth: 0.1, phaseDeg: 90 },
      envelope: 'swell',
      breathiness: [0.4, 0.1],
      pitches: [{ midi: 64, durSec: 0.25 }, { midi: 67, durSec: 0.25 }],
      align: 'nucleus',
      singersFormant: 0.4,
      tilt: -0.2,
      word: 'lala',
      wordId: 3,
    };
    const spec = buildVoxSpec({ syllables: [full], durationSec: 2 }, [{ path: '/tmp/la.wav' }]);
    const emitted = new Set(Object.keys(spec.syllables[0]));
    for (const key of Object.keys(full)) {
      if (key === 'text' || key === 'word' || key === 'wordId') continue;
      expect(emitted.has(key)).toBe(true);
    }
  });

  it('omitted optionals land as the documented defaults, never as undefined', () => {
    const spec = buildVoxSpec(
      { syllables: [{ text: 'la', midi: 60, startSec: 0, durSec: 0.5 }], durationSec: 1 },
      [{ path: '/tmp/la.wav' }],
    );
    const syl = spec.syllables[0];
    expect(syl.pitchMode).toBe('lock');
    expect(syl.timeMode).toBe('fill');
    expect(syl.gain).toBe(1);
    expect(syl.kind).toBe('syllable');
    expect(syl.reverse).toBe(false);
  });
});

describe('renderVocalLine', () => {
  let outDir: string;

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-test-out-'));
  });

  afterEach(() => {
    __setBackendForTests(undefined);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('refuses a platform with no speech synthesiser, naming the platform', async () => {
    __setBackendForTests(null);
    await expect(renderVocalLine(makeRequest(['a']), outDir)).rejects.toThrow(VocalSynthError);
    await expect(renderVocalLine(makeRequest(['a']), outDir)).rejects.toThrow(/needs macOS or Windows/);
  });

  it('refuses an empty request', async () => {
    __setBackendForTests(new FakeBackend());
    await expect(renderVocalLine(makeRequest([]), outDir)).rejects.toThrow(/No syllables/);
  });

  it('refuses a pathological request before forking any process', async () => {
    const backend = new FakeBackend();
    __setBackendForTests(backend);
    const huge = makeRequest(Array.from({ length: 3000 }, () => 'la'));
    await expect(renderVocalLine(huge, outDir)).rejects.toThrow(/Too many syllables/);
    // The guard must come BEFORE synthesis, or it protects nothing.
    expect(backend.spoken).toHaveLength(0);
  });

  it('speaks each distinct syllable once, however often it repeats', async () => {
    const backend = new FakeBackend();
    __setBackendForTests(backend);
    // 8 slots, 3 distinct syllables — every spawn costs ~100ms, so a sung
    // phrase must not pay for its repeats.
    const req = makeRequest(['la', 'di', 'da', 'la', 'di', 'da', 'la', 'la']);
    await renderVocalLine(req, outDir).catch(() => {
      /* stage 2 needs the real binary; the cache is what is under test */
    });
    expect(backend.spoken).toHaveLength(3);
    expect(backend.spoken.map((s) => s.text).sort()).toEqual(['da', 'di', 'la']);
  });

  it('passes the requested voice through to the synthesiser', async () => {
    const backend = new FakeBackend();
    __setBackendForTests(backend);
    await renderVocalLine({ ...makeRequest(['la']), ttsVoice: 'Zarvox' }, outDir).catch(() => {});
    expect(backend.spoken[0].voice).toBe('Zarvox');
  });

  it('treats the same syllable in different voices as different work', async () => {
    const backend = new FakeBackend();
    __setBackendForTests(backend);
    await renderVocalLine({ ...makeRequest(['la', 'la']), ttsVoice: 'A' }, outDir).catch(() => {});
    const first = backend.spoken.length;
    await renderVocalLine({ ...makeRequest(['la', 'la']), ttsVoice: 'B' }, outDir).catch(() => {});
    expect(first).toBe(1);
    expect(backend.spoken).toHaveLength(2);
    expect(backend.spoken.map((s) => s.voice)).toEqual(['A', 'B']);
  });

  it('surfaces a synthesis failure rather than rendering silence', async () => {
    __setBackendForTests(new ThrowingBackend());
    await expect(renderVocalLine(makeRequest(['la']), outDir)).rejects.toThrow(
      /speech subsystem unavailable/,
    );
  });

  it('leaves no scratch directory behind, even when a render fails', async () => {
    // A private temp dir for THIS render: counting sas-vox-* in the SHARED tmpdir raced parallel
    // suites rendering their own.
    const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-test-tmp-'));
    // Where the render's syllables are spoken: inside its scratch dir.
    const spokenTo: string[] = [];
    class RecordingBackend extends FakeBackend {
      override async speak(text: string, outPath: string, voice?: string): Promise<void> {
        spokenTo.push(outPath);
        return super.speak(text, outPath, voice);
      }
    }
    try {
      mockTmpRedirect = privateTmp;
      __setBackendForTests(new RecordingBackend());
      await renderVocalLine(makeRequest(['la']), outDir).catch(() => {});
    } finally {
      mockTmpRedirect = null;
    }
    try {
      // The render really made its scratch dir here (a real check, not a vacuous one)…
      expect(spokenTo.length).toBeGreaterThan(0);
      expect(path.relative(privateTmp, spokenTo[0]).split(path.sep)[0]).toMatch(/^sas-vox-/);
      // …and removed it, though the render failed (stage 2 has no real binary here).
      expect(fs.readdirSync(privateTmp).filter((d) => d.startsWith('sas-vox-'))).toEqual([]);
    } finally {
      fs.rmSync(privateTmp, { recursive: true, force: true });
    }
  });
});


describe('model-voice routing', () => {
  // Fabricated install + a SCRIPTED fake engine: the routing and arg-building
  // are real; only the 20MB binary is stand-in. CI never builds natives, so
  // nothing here may depend on the staged sas-audio-tool succeeding.
  let userData: string;

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-route-'));
    mockEngineAsked.length = 0;
  });

  afterEach(() => {
    __setBackendForTests(undefined);
    fs.rmSync(userData, { recursive: true, force: true });
  });

  function fabricate(modelId: string, expectFiles: string[], extractDir: string): void {
    const dir = path.join(userData, 'tts-models', extractDir);
    for (const f of expectFiles) {
      const full = path.join(dir, f);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (f === 'espeak-ng-data') fs.mkdirSync(full, { recursive: true });
      else fs.writeFileSync(full, 'x');
    }
    void modelId;
  }

  /** The engine as its installer leaves it. */
  function installEngine(): string {
    const bin = path.join(userData, 'tts-models', 'engine', 'bin', process.platform === 'win32' ? 'sherpa-onnx-offline-tts.exe' : 'sherpa-onnx-offline-tts');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, 'the engine', { mode: 0o755 });
    return bin;
  }

  it('lists model voices AFTER the system ones once installed', async () => {
    __setBackendForTests(new FakeBackend([{ name: 'Zarvox', locale: 'en_US' }]));
    fabricate('kokoro-en-v0_19', ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data'], 'kokoro-int8-en-v0_19');
    const voices = await listSystemVoices(userData);
    expect(voices[0].name).toBe('Zarvox'); // the system stays the default
    expect(voices.some((v) => v.name === 'kokoro:af_bella')).toBe(true);
    expect(voices.some((v) => v.name.startsWith('piper:'))).toBe(false);
  });

  it('falls back to the system default when the model voice is NOT installed', async () => {
    const backend = new FakeBackend();
    __setBackendForTests(backend);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-route-out-'));
    await renderVocalLine(
      { ...makeRequest(['la']), ttsVoice: 'kokoro:af_bella' },
      outDir,
      userData,
    ).catch(() => {});
    // The OS backend spoke it — with NO voice (the default), never the model id.
    expect(backend.spoken).toHaveLength(1);
    expect(backend.spoken[0].voice).toBeUndefined();
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('routes installed piper voices through the engine with vits args', async () => {
    __setBackendForTests(new FakeBackend());
    fabricate(
      'piper-en_US-lessac-medium',
      ['en_US-lessac-medium.onnx', 'tokens.txt', 'espeak-ng-data'],
      'vits-piper-en_US-lessac-medium',
    );
    const engine = installEngine();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-route-out-'));
    await renderVocalLine(
      { ...makeRequest(['la']), ttsVoice: 'piper:en_US-lessac-medium' },
      outDir,
      userData,
    ).catch(() => {
      /* stage 2 needs the native binary; the routing is what is under test */
    });
    expect(mockEngineAsked.map(({ program }) => program)).toEqual([engine]);
    const log = mockEngineAsked[0].args.join(' ');
    expect(log).toContain('--vits-model=');
    expect(log).toContain('en_US-lessac-medium.onnx');
    expect(log).toContain('--vits-data-dir=');
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('routes kokoro voices with the speaker id', async () => {
    __setBackendForTests(new FakeBackend());
    fabricate('kokoro-en-v0_19', ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'espeak-ng-data'], 'kokoro-int8-en-v0_19');
    const engine = installEngine();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-route-out-'));
    await renderVocalLine(
      { ...makeRequest(['la']), ttsVoice: 'kokoro:bm_george' },
      outDir,
      userData,
    ).catch(() => {});
    expect(mockEngineAsked.map(({ program }) => program)).toEqual([engine]);
    const log = mockEngineAsked[0].args.join(' ');
    expect(log).toContain('--kokoro-model=');
    expect(log).toContain('--sid=9');
    fs.rmSync(outDir, { recursive: true, force: true });
  });
});

describe('planSynthUnits (word-level synthesis grouping)', () => {
  const syl = (text: string, extra: Partial<VocalSyllableSpec> = {}): VocalSyllableSpec => ({
    text,
    midi: 60,
    startSec: 0,
    durSec: 0.25,
    ...extra,
  });

  it('groups consecutive syllables of the same wordId into one utterance', () => {
    const units = planSynthUnits([
      syl('sing', { word: 'singing', wordId: 1 }),
      syl('ing', { word: 'singing', wordId: 1 }),
      syl('loud', { word: 'loud', wordId: 2 }),
    ]);
    expect(units).toEqual([
      { text: 'singing', indices: [0, 1] },
      { text: 'loud', indices: [2] },
    ]);
  });

  it('repeated words with DIFFERENT ids stay separate utterances', () => {
    const units = planSynthUnits([
      syl('rea', { word: 'really', wordId: 1 }),
      syl('lly', { word: 'really', wordId: 1 }),
      syl('rea', { word: 'really', wordId: 2 }),
      syl('lly', { word: 'really', wordId: 2 }),
    ]);
    expect(units.map((u) => u.indices)).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });

  it('ungrouped syllables and inhales each stand alone', () => {
    const units = planSynthUnits([
      syl('la'),
      syl('haaah', { kind: 'inhale', word: 'x', wordId: 9 }),
      syl('da', { word: 'da', wordId: 5 }),
    ]);
    expect(units.map((u) => u.text)).toEqual(['la', 'haaah', 'da']);
  });

  it('the wavSegment slice map reaches the spec, but never for single-syllable words', () => {
    const req: RenderVocalLineRequest = {
      durationSec: 2,
      syllables: [
        syl('sing', { word: 'singing', wordId: 1 }),
        syl('ing', { word: 'singing', wordId: 1 }),
        syl('loud', { word: 'loud', wordId: 2 }),
      ],
    };
    const spec = buildVoxSpec(req, [
      { path: '/tmp/w1.wav', segment: { count: 2, index: 0 } },
      { path: '/tmp/w1.wav', segment: { count: 2, index: 1 } },
      { path: '/tmp/w2.wav' },
    ]);
    expect(spec.syllables[0].wavSegment).toEqual({ count: 2, index: 0 });
    expect(spec.syllables[1].wavSegment).toEqual({ count: 2, index: 1 });
    expect('wavSegment' in spec.syllables[2]).toBe(false);
  });

  it('humanize reaches the spec top level only when requested', () => {
    const base: RenderVocalLineRequest = {
      durationSec: 1,
      syllables: [syl('la')],
    };
    const plain = buildVoxSpec(base, [{ path: '/a.wav' }]) as Record<string, unknown>;
    expect('humanize' in plain).toBe(false);
    const spiced = buildVoxSpec(
      { ...base, humanize: { seed: 42, pitchCents: 12, timingMs: 10, vibratoJitter: 0.7 } },
      [{ path: '/a.wav' }],
    ) as Record<string, unknown>;
    expect(spiced.humanize).toEqual({ seed: 42, pitchCents: 12, timingMs: 10, vibratoJitter: 0.7 });
  });

  it('a vibrato request without every knob still emits complete defaults', () => {
    const spec = buildVoxSpec(
      {
        durationSec: 1,
        syllables: [syl('la', { vibrato: { depthCents: 60 } })],
      },
      [{ path: '/a.wav' }],
    );
    expect(spec.syllables[0].vibrato).toEqual({
      rateHz: 5.2,
      depthCents: 60,
      onsetMs: 350,
      riseMs: 250,
      ampDepth: 0.12,
      phaseDeg: 0,
    });
    // And absence stays absent — a bare syllable must not grow vibrato.
    const bare = buildVoxSpec(
      { durationSec: 1, syllables: [syl('la')] },
      [{ path: '/a.wav' }],
    );
    expect('vibrato' in bare.syllables[0]).toBe(false);
  });
});
