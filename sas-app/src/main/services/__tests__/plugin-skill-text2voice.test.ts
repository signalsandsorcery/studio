/**
 * @jest-environment node
 *
 * J-t2v (S-871). Steve, verbatim (D-499): "Signals & Sorcery must be able to operate 100% headless for 100% of
 * functionality".
 *
 * Text2Voice's `render_vocal_line` skill: the app's handler (plugin-skill-text2voice.ts) reaches the plugin's own
 * `singTextFromParams` and maps its result and its `SingTextError` refusals onto an OperationResult. The mapping is
 * pinned with a mocked plugin module (the injectable loader, never a virtual mock); one case runs the REAL plugin
 * export over an in-memory host and checks that every host method its pipeline calls is served on core projects
 * (plugin-host-core-classification.ts), which is what CORE_SERVED_PLUGIN_SKILLS claims.
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import type { PluginHost } from '../../../shared/types/plugin-sdk.types';
import {
  TEXT2VOICE_PLUGIN_ID,
  TEXT2VOICE_SKILL_ID,
  TEXT2VOICE_TOOL,
  SING_TEXT_ERROR_CODES,
  renderVocalLineSkill,
  setText2VoiceModuleLoaderForTests,
  type SingTextResult,
} from '../plugin-skill-text2voice';
import { getSkillRegistration } from '../plugin-skill-handlers';
import { CORE_SERVED_PLUGIN_SKILLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { EXCLUDED_HOST_METHODS } from '../../tools/plugin-host-coverage-ledger';

const RESULT: SingTextResult = {
  sceneId: 'scene-1',
  readingTrackId: 'eng-1',
  readingDbId: 'db-1',
  created: true,
  phrase: 'all matter is light',
  lanes: [
    { trackId: 'eng-1', dbId: 'db-1', voiceIndex: 0, label: 'lead' },
    { trackId: 'eng-2', dbId: 'db-2', voiceIndex: 1, label: 'third' },
  ],
  mutedTrackIds: ['eng-2'],
  notices: ['Composed new music and new words'],
};

class SingTextError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'SingTextError';
  }
}

const NO_HOST = {} as unknown as PluginHost;

afterEach(() => setText2VoiceModuleLoaderForTests(null));

function withModule(singTextFromParams: unknown): void {
  setText2VoiceModuleLoaderForTests(async () => ({ singTextFromParams }));
}

describe('registration', () => {
  it('is a deferred plugin skill, served on core projects', () => {
    const reg = getSkillRegistration(TEXT2VOICE_PLUGIN_ID, TEXT2VOICE_SKILL_ID);
    expect(reg?.handler).toBe(renderVocalLineSkill);
    expect(reg?.deferLoading).toBeUndefined(); // default true: reached through tool_search, like stems
    expect(TEXT2VOICE_TOOL).toBe('plugin:@signalsandsorcery/text2voice-generator:render_vocal_line');
    expect(CORE_SERVED_PLUGIN_SKILLS.has(TEXT2VOICE_TOOL)).toBe(true);
    expect(classifyToolForCore(TEXT2VOICE_TOOL)).toEqual({ core: 'native', route: 'as-is', why: 'panel-host' });
  });

  it('the host ledger no longer names a headless gap for renderVocalLine', () => {
    const note = EXCLUDED_HOST_METHODS.renderVocalLine?.note ?? '';
    expect(note).not.toContain('HEADLESS GAP');
    expect(note).toContain(TEXT2VOICE_TOOL);
  });
});

describe('the result', () => {
  it('passes the params through and maps a sung reading, with an unmute next step per muted lane', async () => {
    const seen: Array<Record<string, unknown>> = [];
    withModule(async (_host: PluginHost, params: Record<string, unknown>) => {
      seen.push(params);
      return RESULT;
    });
    const r = await renderVocalLineSkill({ text: 'Under the bridge', voices: 2 }, NO_HOST);
    expect(seen).toEqual([{ text: 'Under the bridge', voices: 2 }]);
    expect(r.success).toBe(true);
    expect(r.action).toBe(TEXT2VOICE_TOOL);
    expect(r.message).toContain('"all matter is light" on 2 voices');
    expect(r.message).toContain('1 lane is muted');
    expect(r.changes).toMatchObject({ readingTrackId: 'eng-1', mutedTrackIds: ['eng-2'], created: true });
    expect(r.nextSteps?.[0]).toEqual({
      description: 'Unmute third to hear it',
      cli: 'sas run dsl_track_mute -p trackId=eng-2 -p mute=false',
      mcp: { tool: 'dsl_track_mute', args: { trackId: 'eng-2', mute: false } },
      priority: 'primary',
    });
  });

  it('nothing muted: no unmute step', async () => {
    withModule(async () => ({ ...RESULT, created: false, mutedTrackIds: [] }));
    const r = await renderVocalLineSkill({ text: 'x' }, NO_HOST);
    expect(r.success).toBe(true);
    expect(r.message).toMatch(/^Sang again/);
    expect(r.nextSteps?.some((s) => s.mcp?.tool === 'dsl_track_mute')).toBe(false);
  });

  it('an unknown shape is reported, never trusted', async () => {
    withModule(async () => ({ ok: true }));
    const r = await renderVocalLineSkill({ text: 'x' }, NO_HOST);
    expect(r).toMatchObject({ success: false, error: 'text2voice_shape' });
  });

  it('a plugin build without singTextFromParams answers a remediation', async () => {
    setText2VoiceModuleLoaderForTests(async () => ({ default: {} }));
    const r = await renderVocalLineSkill({ text: 'x' }, NO_HOST);
    expect(r).toMatchObject({ success: false, error: 'text2voice_skill_unavailable' });
    expect(r.remediation?.category).toBe('plugin_not_enabled');
    setText2VoiceModuleLoaderForTests(async () => {
      throw new Error('cannot load');
    });
    expect(await renderVocalLineSkill({ text: 'x' }, NO_HOST)).toMatchObject({ success: false, error: 'text2voice_skill_unavailable' });
  });
});

describe('the refusals (SingTextError codes)', () => {
  const CATEGORY: Record<string, string> = {
    bad_input: 'validation_failed',
    host_too_old: 'plugin_not_enabled',
    no_active_scene: 'no_active_scene',
    scene_not_active: 'unsupported_value',
    track_not_found: 'track_not_found',
    render_failed: 'unknown',
  };

  it.each([...SING_TEXT_ERROR_CODES])('%s keeps its code and gets its remediation', async (code) => {
    withModule(async () => {
      throw new SingTextError(code, `refused: ${code}`);
    });
    const r = await renderVocalLineSkill({ text: 'x', sceneId: 'scene-9' }, NO_HOST);
    expect(r).toMatchObject({ success: false, error: code, message: `refused: ${code}` });
    expect(r.remediation?.category).toBe(CATEGORY[code]);
    if (code === 'scene_not_active') expect(r.remediation?.mcp).toEqual({ tool: 'scene_activate', args: { sceneId: 'scene-9' } });
  });

  it('any other error is render_failed', async () => {
    withModule(async () => {
      throw new Error('the model is not signed in');
    });
    const r = await renderVocalLineSkill({ text: 'x' }, NO_HOST);
    expect(r).toMatchObject({ success: false, error: 'render_failed', message: 'the model is not signed in' });
  });
});

describe('the real plugin export', () => {
  /** An in-memory host (the plugin's own test rig, reduced) that records every method the pipeline calls. */
  function recordingHost(): { host: PluginHost; called: Set<string>; clips: string[] } {
    const tracks: Array<{ id: string; dbId: string; name: string }> = [];
    const data = new Map<string, unknown>();
    const clips: string[] = [];
    const called = new Set<string>();
    let n = 0;
    const answer = (req: { toolConfig?: { functionCallingConfig?: { allowedFunctionNames?: string[] } } }): unknown => {
      const name = req.toolConfig?.functionCallingConfig?.allowedFunctionNames?.[0] ?? 'submit_text2voice';
      const phrase = 'all matter is light';
      const syllables = ['all', 'mat', 'ter', 'is', 'light'];
      const args = name.endsWith('_words')
        ? { phrase, syllables }
        : { phrase, syllables, rhythm: syllables.map(() => 1), voices: [{ label: 'lead', notes: syllables.map((_, i) => ({ degree: i % 5, octave: 0, rest: false })) }] };
      return { candidates: [{ content: { parts: [{ functionCall: { name, args } }] } }] };
    };
    const impl: Record<string, (...a: never[]) => unknown> = {
      getActiveSceneId: () => 'scene-1',
      getPluginTracks: async () => tracks.map((t) => ({ ...t })),
      createTrack: async (o: { name?: string }) => {
        n += 1;
        const t = { id: `eng-${n}`, dbId: `db-${n}`, name: o.name ?? `t${n}` };
        tracks.push(t);
        return { ...t };
      },
      deleteTrack: async (id: string) => {
        const i = tracks.findIndex((t) => t.id === id);
        if (i >= 0) tracks.splice(i, 1);
      },
      getSceneData: async (_s: string, key: string) => (data.has(key) ? JSON.parse(JSON.stringify(data.get(key))) : null),
      setSceneData: async (_s: string, key: string, value: unknown) => {
        data.set(key, JSON.parse(JSON.stringify(value)));
      },
      deleteSceneData: async (_s: string, key: string) => {
        data.delete(key);
      },
      getAllSceneData: async () => Object.fromEntries(data),
      getMusicalContext: async () => ({ key: 'C', mode: 'major', bpm: 120, bars: 4, genre: null, timeSignature: '4/4', chordProgression: [{ symbol: 'C', startQn: 0, endQn: 16 }], contractPrompt: null }),
      generateWithLLMTools: async (req: never) => answer(req),
      renderVocalLine: async () => ({ filePath: `/tmp/render-${clips.length + 1}.wav`, durationSec: 8, unvoicedIndices: [] }),
      listSystemVoices: async () => [],
      writeAudioClip: async (_trackId: string, filePath: string) => {
        clips.push(filePath);
      },
      setTrackVolume: async () => undefined,
      setTrackPan: async () => undefined,
      setTrackMute: async () => undefined,
      setTrackRole: async () => undefined,
      showToast: () => undefined,
    };
    const host = new Proxy(impl, {
      get(target, prop: string | symbol): unknown {
        if (typeof prop !== 'string' || !(prop in target)) return undefined;
        const fn = target[prop];
        return (...a: never[]): unknown => {
          called.add(prop);
          return fn(...a);
        };
      },
    }) as unknown as PluginHost;
    return { host, called, clips };
  }

  it('sings through the real singTextFromParams, calling only host methods served on core', async () => {
    const { host, called, clips } = recordingHost();
    const r = await renderVocalLineSkill({ text: 'Under the bridge all matter is light, and the river keeps the time.', voices: 2 }, host);
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ created: true, phrase: 'all matter is light' });
    expect(clips).toHaveLength(2);
    expect(called.has('renderVocalLine')).toBe(true);
    expect(called.has('writeAudioClip')).toBe(true);
    const refused = [...called].filter((m) => classifyHostMethodForCore(m).core === 'unsupported');
    expect(refused).toEqual([]);
  });
});
