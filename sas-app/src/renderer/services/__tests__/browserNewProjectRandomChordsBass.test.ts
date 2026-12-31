import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';
import { chordSymbolToMidi } from '../chord-to-pitches';

interface Note {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
}

interface ShimApi {
  binding: {
    newProject: (opts?: { name?: string }) => Promise<{ success: boolean; projectId?: string }>;
  };
  projectBinding: {
    getCurrentProject: () => Promise<{
      success: boolean;
      project: {
        id: string;
        activeSceneId: string;
        scenes: Array<{
          id: string;
          chordProgression: {
            key: { tonic: string; mode: string };
            chords: string[];
          };
        }>;
      };
    }>;
    saveSceneChordProgression: (params: {
      sceneId?: string;
      chordProgression: {
        key: { tonic: string; mode: string };
        chords: Array<{ root: string; quality: string; position: number }>;
      };
    }) => Promise<{ success: boolean }>;
  };
  contractPrompt: {
    generate: (params: {
      prompt: string;
      bars?: 2 | 4 | 8 | 16;
      sceneId?: string;
      barsAuthority?: 'prompt' | 'caller';
      shuffle?: boolean;
      rerollKey?: boolean;
    }) => Promise<{
      success: boolean;
      parameters?: {
        bpm: number;
        key: { tonic: string; mode: string };
        style: string;
        genre: string | null;
      };
      chords?: string[];
    }>;
  };
  pluginHost: {
    invoke: (pluginId: string, method: string, args: unknown[], activeSceneId?: string | null) => Promise<unknown>;
  };
}

function toPositionChords(chords: readonly string[]) {
  return chords.map((c, position) => {
    const [root, quality] = c.split(':');
    return { root: root || 'C', quality: quality || 'maj', position };
  });
}

describe('New projects with random chord progressions produce distinct chords and Bass MIDI', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    global.fetch = origFetch;
    const win = window as unknown as Record<string, unknown>;
    delete win.__SAS_CLERK_GET_TOKEN__;
    jest.restoreAllMocks();
  });

  it('signed-out: creating multiple new projects with shuffled chords produces distinct progressions and distinct, chord-locked Bass MIDI', async () => {
    const api = loadBrowserShim<ShimApi>();

    const projectSummaries: Array<{
      projectId: string;
      keyLabel: string;
      chordSig: string;
      midiSig: string;
      notes: Note[];
      bar0RootPc: number;
    }> = [];

    for (let i = 0; i < 4; i++) {
      const created = await api.binding.newProject({ name: `Song ${i + 1}` });
      expect(created.success).toBe(true);

      // Brand-new project starts with persisted 16-beat chords (never undefined C-drone mismatch)
      const initialCtx = (await api.pluginHost.invoke(
        '@signalsandsorcery/bass-generator',
        'getMusicalContext',
        [],
        'scene-1',
      )) as { chords: string[]; chordProgression: Array<{ symbol: string }> };
      expect(initialCtx.chords).toHaveLength(16);
      expect(initialCtx.chordProgression.length).toBeGreaterThanOrEqual(4);

      // Click 🎲 Key + Chords shuffle (exact call LoopWorkstation.shuffleViaAI makes)
      const shuffled = await api.contractPrompt.generate({
        prompt: 'a fresh chord progression',
        bars: 4,
        sceneId: 'scene-1',
        barsAuthority: 'caller',
        shuffle: true,
        rerollKey: true,
      });
      expect(shuffled.success).toBe(true);
      expect(shuffled.parameters?.key).toBeDefined();
      expect(shuffled.chords).toHaveLength(16);

      const saved = await api.projectBinding.saveSceneChordProgression({
        sceneId: 'scene-1',
        chordProgression: {
          key: shuffled.parameters!.key,
          chords: toPositionChords(shuffled.chords!),
        },
      });
      expect(saved.success).toBe(true);

      // Generate Bassline via pluginHost.generateWithLLM
      const llmRes = (await api.pluginHost.invoke(
        '@signalsandsorcery/bass-generator',
        'generateWithLLM',
        [{ system: 'bass system', user: 'User request: ""\n\nCompose the bassline now — output the JSON.' }],
        'scene-1',
      )) as { content: string };

      const parsed = JSON.parse(llmRes.content) as { notes: Note[] };
      expect(parsed.notes.length).toBeGreaterThanOrEqual(8);

      // Verify strict monophony and bass register [26..55]
      for (let n = 0; n < parsed.notes.length; n++) {
        const cur = parsed.notes[n];
        expect(cur.pitch).toBeGreaterThanOrEqual(26);
        expect(cur.pitch).toBeLessThanOrEqual(55);
        expect(cur.startBeat).toBeGreaterThanOrEqual(0);
        expect(cur.startBeat + cur.durationBeats).toBeLessThanOrEqual(16);
        if (n + 1 < parsed.notes.length) {
          expect(cur.startBeat + cur.durationBeats).toBeLessThanOrEqual(parsed.notes[n + 1].startBeat + 1e-6);
        }
      }

      const bar0RootPc = chordSymbolToMidi(shuffled.chords![0], 2)[0] % 12;
      // First note on/near downbeat anchors on a chord tone of bar 0's chord
      const bar0ChordPcs = new Set(chordSymbolToMidi(shuffled.chords![0], 2).map((p) => p % 12));
      expect(bar0ChordPcs.has(parsed.notes[0].pitch % 12)).toBe(true);

      projectSummaries.push({
        projectId: created.projectId!,
        keyLabel: `${shuffled.parameters!.key.tonic} ${shuffled.parameters!.key.mode}`,
        chordSig: [0, 4, 8, 12].map((idx) => shuffled.chords![idx]).join(' | '),
        midiSig: parsed.notes.map((n) => `${n.pitch}@${n.startBeat}:${n.durationBeats}`).join(','),
        notes: parsed.notes,
        bar0RootPc,
      });
    }

    // Consecutive projects must never collapse to identical progressions or identical Bass MIDI
    const uniqueChords = new Set(projectSummaries.map((p) => p.chordSig));
    const uniqueMidi = new Set(projectSummaries.map((p) => p.midiSig));
    expect(uniqueChords.size).toBeGreaterThanOrEqual(3);
    expect(uniqueMidi.size).toBe(4);
  });

  it('signed-in: diversifies gateway chord shuffles (high temperature + fresh key hint, no repeat within a project, nothing of one project told to another) and passes each project progression into Bass LLM context', async () => {
    const api = loadBrowserShim<ShimApi>(() => {
      localStorage.setItem('sas-auth_token', JSON.stringify('jwt-signed-in'));
    });

    const contractBodies: Array<{ temperature?: number; userContent: string }> = [];
    const bassContextUsers: string[] = [];

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url === '/v1/studio/projects') {
        const id = `cloud-proj-${Math.random().toString(36).slice(2, 8)}`;
        return {
          ok: true,
          status: 201,
          json: async () => ({
            meta: { id, title: body.title ?? 'Untitled', current_generation: 1, updated_at: '2026-12-27T00:00:00Z' },
          }),
        } as Response;
      }
      if (url.endsWith('/v1/gemini/chat/completions')) {
        const messages = (body.messages as Array<{ role: string; content: string }>) ?? [];
        const sys = messages[0]?.content ?? '';
        const usr = messages[1]?.content ?? '';
        if (sys.includes('Extract musical contract JSON')) {
          contractBodies.push({ temperature: body.temperature as number | undefined, userContent: usr });
          // Simulate a stagnant model trying to return the exact same Am-F-C-G progression twice!
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      bpm: 124,
                      key: { tonic: 'A', mode: 'minor' },
                      style: 'electronic',
                      genre: 'electronic',
                      chords: ['A:min', 'F:maj', 'C:maj', 'G:maj'],
                    }),
                  },
                },
              ],
            }),
          } as Response;
        }
        bassContextUsers.push(usr);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    notes: [{ pitch: 36 + bassContextUsers.length * 2, startBeat: 0, durationBeats: 1, velocity: 105 }],
                  }),
                },
              },
            ],
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;

    // Project 1
    await api.binding.newProject({ name: 'Cloud 1' });
    const shuf1 = await api.contractPrompt.generate({
      prompt: 'a fresh chord progression',
      bars: 4,
      sceneId: 'scene-1',
      barsAuthority: 'caller',
      shuffle: true,
      rerollKey: true,
    });
    expect(shuf1.success).toBe(true);
    await api.projectBinding.saveSceneChordProgression({
      sceneId: 'scene-1',
      chordProgression: {
        key: shuf1.parameters!.key,
        chords: toPositionChords(shuf1.chords!),
      },
    });
    await api.pluginHost.invoke(
      '@signalsandsorcery/bass-generator',
      'generateWithLLM',
      [{ system: 'bass', user: 'User request: "punchy bass"' }],
      'scene-1',
    );

    // The model gives the same progression again: within one project it is not taken twice
    const again = await api.contractPrompt.generate({
      prompt: 'a fresh chord progression', bars: 4, sceneId: 'scene-1', barsAuthority: 'caller', shuffle: true, rerollKey: true,
    });
    expect(again.chords!.join(',')).not.toBe(shuf1.chords!.join(','));

    // Project 2
    await api.binding.newProject({ name: 'Cloud 2' });
    const shuf2 = await api.contractPrompt.generate({
      prompt: 'a fresh chord progression',
      bars: 4,
      sceneId: 'scene-1',
      barsAuthority: 'caller',
      shuffle: true,
      rerollKey: true,
    });
    expect(shuf2.success).toBe(true);
    await api.projectBinding.saveSceneChordProgression({
      sceneId: 'scene-1',
      chordProgression: {
        key: shuf2.parameters!.key,
        chords: toPositionChords(shuf2.chords!),
      },
    });
    await api.pluginHost.invoke(
      '@signalsandsorcery/bass-generator',
      'generateWithLLM',
      [{ system: 'bass', user: 'User request: "punchy bass"' }],
      'scene-1',
    );

    expect(contractBodies).toHaveLength(3);
    expect(contractBodies[0].temperature).toBeGreaterThanOrEqual(0.9);
    expect(contractBodies[2].temperature).toBeGreaterThanOrEqual(0.9);
    expect(contractBodies[0].userContent).not.toBe(contractBodies[1].userContent);

    // The project's own request names what to avoid; another project's request is never told what this one holds
    expect(contractBodies[1].userContent).toContain('A:min - F:maj - C:maj - G:maj');
    expect(contractBodies[2].userContent).not.toContain('A:min - F:maj - C:maj - G:maj');
    expect(shuf2.chords!.join(',')).toBe(shuf1.chords!.join(','));

    // Each bass request carries its own project's chords
    expect(bassContextUsers).toHaveLength(2);
    for (const user of bassContextUsers) expect(user).toMatch(/- Chord Progression:.*A/);
  });
});
