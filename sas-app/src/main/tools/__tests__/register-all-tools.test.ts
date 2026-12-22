/**
 * Register All Tools Tests
 *
 * Tests that all tool groups are registered with the ToolRegistry.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock all tool modules with arrays
jest.mock('../scene-operations', () => ({
  sceneTools: [
    { name: 'create_scene', handler: jest.fn() },
    { name: 'delete_scene', handler: jest.fn() },
  ],
}));

jest.mock('../transport-controls', () => ({
  transportTools: [
    { name: 'transport_play', handler: jest.fn() },
  ],
}));

jest.mock('../track-operations', () => ({
  trackTools: [
    { name: 'create_track', handler: jest.fn() },
  ],
}));

jest.mock('../generation-midi-tools', () => ({
  midiGenerationTools: [
    { name: 'generate_midi', handler: jest.fn() },
  ],
}));

jest.mock('../fx-chain-tools', () => ({
  fxChainTools: [
    { name: 'load_fx_chain', handler: jest.fn() },
  ],
}));

jest.mock('../rack-operations', () => ({
  rackTools: [
    { name: 'rack_add_plugin', handler: jest.fn() },
  ],
}));

jest.mock('../project-tools', () => ({
  projectTools: [{ name: 'list_projects', handler: jest.fn() }],
}));

jest.mock('../audition-tools', () => ({
  auditionTools: [
    { name: 'sas_audition', handler: jest.fn(), scope: 'scene', autoBindSceneId: true },
  ],
}));

jest.mock('../measurement-tools', () => ({
  measurementTools: [
    { name: 'sas_measure', handler: jest.fn(), scope: 'project' },
    { name: 'sas_verify_outcome', handler: jest.fn(), scope: 'project' },
  ],
}));

jest.mock('../musical-context-tools', () => ({
  musicalContextTools: [
    { name: 'get_musical_context', handler: jest.fn() },
    { name: 'set_musical_context', handler: jest.fn() },
  ],
}));

jest.mock('../export-audio', () => ({
  exportTools: [{ name: 'export_audio', handler: jest.fn() }],
}));

jest.mock('../sample-tools', () => ({
  sampleTools: [
    { name: 'search_samples', handler: jest.fn() },
    { name: 'import_samples', handler: jest.fn() },
    { name: 'add_sample_track', handler: jest.fn() },
  ],
}));

jest.mock('../audio-bridge-tools', () => ({
  audioBridgeTools: [{ name: 'process_audio', handler: jest.fn() }],
}));

// Mock ToolRegistry
const mockRegisterAll = jest.fn();
const mockRegister = jest.fn();
const mockSize = 8; // total tools across all groups
const mockRegistry = {
  registerAll: mockRegisterAll,
  register: mockRegister,
  get size(): number { return mockSize; },
};

jest.mock('../../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: jest.fn().mockReturnValue(mockRegistry),
  },
}));

// Mock tool-search so register-all-tools can import it without loading the
// full service graph.
jest.mock('../../services/tool-search', () => ({
  toolSearchDefinition: { name: 'tool_search', handler: jest.fn() },
}));

jest.mock('../../workflows/compose-scene-tool', () => ({
  composeSceneTool: { name: 'compose_scene', handler: jest.fn() },
}));

jest.mock('../../workflows/add-instrument-tool', () => ({
  addInstrumentTool: { name: 'add_instrument', handler: jest.fn() },
}));

jest.mock('../../workflows/play-scene-tool', () => ({
  playSceneTool: { name: 'play_scene', handler: jest.fn() },
}));

import { registerAllTools } from '../register-all-tools';
import { RETIRED_TOOLS } from '../tool-core-classification';

describe('register-all-tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should register all 71 tool groups', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledTimes(71);
  });

  it('should register scene tools', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'create_scene' }),
      ])
    );
  });

  it('should register the local arrangement tools project-scoped', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'arrangement_start', deferLoading: true }),
        expect.objectContaining({ name: 'arrangement_status', readOnly: true }),
      ]),
      { scope: 'project' }
    );
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'arrangement_set_layer', deferLoading: true }),
        expect.objectContaining({ name: 'arrangement_get', readOnly: true }),
      ]),
      { scope: 'project' }
    );
  });

  it('should register the goal ledger tools project-scoped and deferred (S-388)', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'goal_create', deferLoading: true }),
        expect.objectContaining({ name: 'goal_briefing', deferLoading: true, readOnly: true }),
        expect.objectContaining({ name: 'goal_current', deferLoading: true, readOnly: true }),
        expect.objectContaining({ name: 'memory_write', deferLoading: true }),
        expect.objectContaining({ name: 'memory_query', deferLoading: true, readOnly: true }),
      ]),
      { scope: 'project' }
    );
  });

  it('should register anchor_mix scene-scoped on the default surface', () => {
    registerAllTools();

    // Not deferred: gain-staging is a first-class mix gesture, and the tool is
    // what the ⚓ modal calls too (one surface, per the tool-parity rule).
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'anchor_mix', scope: 'scene' }),
      ])
    );
  });

  it('should register the S-389 judge (sas_measure + sas_verify_outcome) project-scoped', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'sas_measure' }),
        expect.objectContaining({ name: 'sas_verify_outcome' }),
      ]),
      { scope: 'project' }
    );
  });

  it('should be safe to call multiple times', () => {
    registerAllTools();
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledTimes(142); // 71 groups, each registered twice
  });

  it('should register the Phase-2 panel-parity tools (MIDI editing on the default surface, drum kit deferred)', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'midi_read_notes', scope: 'scene' }),
        expect.objectContaining({ name: 'midi_write_notes', scope: 'scene' }),
      ])
    );
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'dsl_set_drum_kit', scope: 'scene', deferLoading: true }),
      ])
    );
    // Preset by-name pair rides the presetTools group: dsl_set_preset on the
    // default surface, dsl_list_presets deferred.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'dsl_set_preset', scope: 'scene' }),
        expect.objectContaining({ name: 'dsl_list_presets', scope: 'scene', deferLoading: true }),
      ])
    );
  });

  it('should register the Transition Designer tools project-scoped + deferred', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'transition_add_crossfade', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'transition_add_fade', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'transition_remove', scope: 'project', deferLoading: true }),
      ])
    );
  });

  it('should register the Phase-3 deck / clip-launcher tools project-scoped + deferred', () => {
    registerAllTools();

    // deckTools group (registered with a { scope: 'project' } options arg).
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'deck_set_bpm', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'deck_set_loop_bars', scope: 'project', deferLoading: true }),
      ]),
      expect.anything(),
    );
    // clipLauncherTools group.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'clip_launcher_set_enabled', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'clip_launcher_set_quantisation', scope: 'project', deferLoading: true }),
      ]),
      expect.anything(),
    );
  });

  it('should register the Phase-4 audio I/O + calibration tools project-scoped + deferred', () => {
    registerAllTools();

    // audioRoutingTools group (registered with a { scope: 'project' } options arg).
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'audio_get_device_capabilities',
          scope: 'project',
          deferLoading: true,
        }),
        expect.objectContaining({
          name: 'audio_apply_routing_config',
          scope: 'project',
          deferLoading: true,
        }),
        expect.objectContaining({
          name: 'audio_use_system_default_device',
          scope: 'project',
          deferLoading: true,
        }),
        expect.objectContaining({ name: 'audio_test_tone', scope: 'project', deferLoading: true }),
      ]),
      expect.anything(),
    );
    // recordingTools group — input_set_gain records a mic probe, so it is
    // irreversible (approval-gated); input_set_latency instead consent-gates
    // only its probe mode (consent hybrid), so it is NOT irreversible.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'input_set_gain',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
        expect.objectContaining({ name: 'input_set_latency', scope: 'project', deferLoading: true }),
      ]),
      expect.anything(),
    );
    // track_set_output rides the trackTools group, which is MOCKED in this
    // file — its scene scope + deferLoading are asserted in
    // track-operations.test.ts instead.
  });

  it('should register the Phase-5 user-sample + plugin-mgmt + ableton-clear + texture tools', () => {
    registerAllTools();

    // userSampleTools group (registered with a { scope: 'project' } options
    // arg; each definition carries scope + deferLoading itself).
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'user_sample_scan', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'user_sample_import', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'user_sample_list', scope: 'project', deferLoading: true }),
        expect.objectContaining({ name: 'user_sample_usage', scope: 'project', deferLoading: true }),
        expect.objectContaining({
          name: 'user_sample_remove',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
        expect.objectContaining({
          name: 'user_sample_disable_factory',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
      ]),
      expect.anything(),
    );
    // pluginManagementTools group additions — both irreversible (uninstall
    // deletes files; install downloads + runs third-party code).
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'plugin_remove',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
        expect.objectContaining({
          name: 'plugin_install',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
      ]),
      expect.anything(),
    );
    // abletonExportTools group addition.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ableton_clear_exports',
          scope: 'project',
          deferLoading: true,
          irreversible: true,
        }),
      ]),
      expect.anything(),
    );
    // audioTextureTools rides applyPolicy('scene') + the AUTO_BIND_SCENE_ID
    // set, so the registered def must carry autoBindSceneId: true.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'audio_texture_generate',
          scope: 'scene',
          deferLoading: true,
          autoBindSceneId: true,
        }),
      ]),
    );
  });

  it('should register the manual fill / stutter / reverse tools', () => {
    registerAllTools();

    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: 'dsl_generate_fill' }),
        expect.objectContaining({ name: 'dsl_midi_stutter' }),
        expect.objectContaining({ name: 'dsl_midi_reverse' }),
      ])
    );
  });

  it('should register the Phase 1d new granular tools', () => {
    registerAllTools();

    // list_projects is registered via register.registerAll with an options
    // object as second arg (project scope), not via applyPolicy wrapper.
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: 'list_projects' })]),
      expect.anything(),
    );
    expect(mockRegisterAll).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: 'get_musical_context' })])
    );
  });

  it('should register the tool_search discovery tool (always visible, not in registerAll groups)', () => {
    registerAllTools();

    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'tool_search' })
    );
  });

  it('should register the compose_scene composite tool', () => {
    registerAllTools();

    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'compose_scene' })
    );
  });

  it('should register the add_instrument composite tool', () => {
    registerAllTools();

    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'add_instrument' })
    );
  });

  it('should register the play_scene composite tool', () => {
    registerAllTools();

    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'play_scene' })
    );
  });

  it('registers no D-674 retired tool (performance stack, Deck B)', () => {
    registerAllTools();
    const names = new Set<string>();
    for (const call of mockRegisterAll.mock.calls) {
      for (const t of call[0] as Array<{ name: string }>) names.add(t.name);
    }
    for (const call of mockRegister.mock.calls) names.add((call[0] as { name: string }).name);
    expect(names.has('deck_play')).toBe(true); // the walk sees the real deck tools
    expect(Object.keys(RETIRED_TOOLS).filter((n) => names.has(n))).toEqual([]);
  });

  describe('Phase 5C creative composites — scope policy', () => {
    // The "make me / now change it" loop is the chat-plugin's primary creative
    // entry point. These three MUST be scene-scoped so they appear on
    // host.listAppTools({scope:'scene'}) without the agent first hitting
    // tool_search. summarize_project stays project-scoped (cross-scene).

    it('registers make_beat as scope=scene', () => {
      registerAllTools();
      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'make_beat', scope: 'scene' }),
      );
    });

    // Regression guard for ~/.claude/plans/mossy-humming-micali.md.
    // After unifying chat + GUI scene composition, make_beat is hidden
    // from the chat-plugin's default surface; chat agents reach
    // compose_scene for "make me X" prompts. make_beat stays in the
    // registry for CLI/MCP/programmatic callers (visible via tool_search).
    // If a future change unsets deferLoading without an explicit ADR,
    // this test fails — forcing the conversation.
    it('marks make_beat deferLoading=true (hidden from default chat surface)', () => {
      registerAllTools();
      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'make_beat',
          scope: 'scene',
          deferLoading: true,
        }),
      );
    });

    it('registers revise_track as scope=scene', () => {
      registerAllTools();
      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'revise_track', scope: 'scene' }),
      );
    });

    it('registers revise_scene as scope=scene', () => {
      registerAllTools();
      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'revise_scene', scope: 'scene' }),
      );
    });

    it('keeps summarize_project as scope=project (cross-scene by definition)', () => {
      registerAllTools();
      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'summarize_project', scope: 'project' }),
      );
    });
  });
});
