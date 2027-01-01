/**
 * SynthGeneratorPanel — Real UI for the @signalsandsorcery/synth-generator plugin
 *
 * Thin family adapter over the SDK panel-core (useGeneratorPanelCore +
 * GeneratorPanelShell, SDK 2.35.0). Everything the pre-extraction monolith
 * carried — track load/reconcile, event subscriptions, prompt persistence,
 * mixer/FX/drawer/piano-roll wiring, crossfade/fade machinery, render
 * skeleton — now lives in the SDK; this file supplies only what is genuinely
 * synth-specific:
 *
 *   - the MIDI system prompt (synth flat-note schema + role)
 *   - Surge/raw dual-path sound serialization (ValueTree vs raw VST3 state)
 *   - the role-driven host.shufflePreset 🎲 with its exhausted-cycle regex
 *   - the single-track generation strategy (LLM → clip → mute → role →
 *     preset → edit-buffer seed)
 *   - identity literals (accent #A78BFA, 'synth-' names)
 *
 * Behavior is pinned by sas-app/src/__tests__/synth-panel-behavior.test.tsx
 * (Phase-0 snapshot + host-call-sequence oracle) — it must pass UNCHANGED
 * against this rewrite. Uses ONLY PluginHost SDK methods — no EngineContext,
 * no window.electronAPI.
 */

import React, { useMemo } from 'react';
import type {
  PluginUIProps,
  PluginHost,
  PluginTrackHandle,
  MidiClipData,
} from '@signalsandsorcery/plugin-sdk';
import {
  GeneratorPanelShell,
  useGeneratorPanelCore,
  createSurgeSoundAdapter,
  formatConcurrentTracks,
  parseLLMNoteResponse,
  panelClipEndSeconds,
  panelMeter,
  panelQuarterNotesPerBar,
  type GeneratorPanelAdapter,
  type GenerationServices,
  type GeneratorTrackState,
} from '@signalsandsorcery/plugin-sdk';
// The MIDI system prompt lives in src/synth-system-prompt.ts (testable module;
// meter-aware since P8a — 4/4 output is byte-pinned by
// __tests__/meter-prompt.test.ts).
import { buildMidiSystemPrompt } from './src/synth-system-prompt';

// ============================================================================
// Constants
// ============================================================================

const MAX_TRACKS = 16;
const ESTIMATED_GENERATION_MS = 15000;

// ============================================================================
// Synth generation strategy (single track: LLM → clip → mute → role → preset)
// ============================================================================

async function generateSynthTrack(
  track: GeneratorTrackState,
  services: GenerationServices,
): Promise<void> {
  const { host } = services;
  const trackId = track.handle.id;

  // 1. Get musical context (for clip timing calculations)
  const musicalContext = await host.getMusicalContext();

  // 2. Get generation context (excludes this track)
  const generationContext = await host.getGenerationContext(trackId);

  // 3. Classify preset category from the prompt
  const presetCategory = await host.classifyPresetCategory(track.prompt);

  // 4. Build user prompt (musical context + scene contract auto-prefixed by
  // the host). The SDK helper renders other tracks' role + prompt + raw MIDI
  // notes-by-chord, so the LLM sees the full scene state. Empty when no other
  // tracks exist — skip the heading rather than emit "(none yet)" noise.
  const concurrentBlock = formatConcurrentTracks(generationContext);

  const promptParts: string[] = [];
  if (concurrentBlock) {
    promptParts.push(concurrentBlock, '');
  }
  promptParts.push(
    `Classified preset category: ${presetCategory}`,
    ``,
    `User request: "${track.prompt}"`,
    ``,
    `Generate MIDI notes for a synth part that fits this context.`,
  );
  const userPrompt = promptParts.join('\n');

  // 5. Call LLM (host auto-prefixes musical context). The scene meter appends
  // the family meter rules on non-4/4 scenes (4/4 = legacy byte-identical).
  const llmResult = await host.generateWithLLM({
    system: buildMidiSystemPrompt(host.getValidRoles(), panelMeter(musicalContext)),
    user: userPrompt,
    responseFormat: 'json',
  });

  // 6. Parse LLM response
  const parsed = parseLLMNoteResponse(llmResult.content);
  if (!parsed || parsed.notes.length === 0) {
    throw new Error('LLM returned no valid MIDI notes');
  }

  // 7. Post-process MIDI
  const processedNotes = await host.postProcessMidi(parsed.notes, {
    quantize: true,
    removeOverlaps: true,
  });

  // 8. Write MIDI clip (loop span sized by the scene meter; 4/4 = legacy)
  const clipData: MidiClipData = {
    startTime: 0,
    endTime: panelClipEndSeconds(musicalContext),
    tempo: musicalContext.bpm,
    notes: processedNotes,
  };
  await host.writeMidiClip(trackId, clipData);

  // Store role in scene data for shuffle/duplicate to use (stable DB UUID key)
  const genDbId = services.engineToDbId(trackId);
  const newRole = parsed.role ?? track.role;
  if (services.activeSceneId && newRole) {
    host
      .setSceneData(services.activeSceneId, services.trackDataKey(genDbId, 'role'), newRole)
      .catch(() => {});
  }

  // Persist the role to tracks.role so the transition generator's layer
  // classifier can see it. Without this, plugin-created synth tracks ship as
  // role=NULL and drop out of the transition chop catalog.
  if (newRole && newRole !== track.role) {
    try {
      await host.setTrackRole(trackId, newRole);
    } catch (err) {
      // Non-fatal — MIDI is already written.
      console.warn('[SynthGeneratorPanel] setTrackRole failed:', err);
    }
  }

  // Apply a matching preset on initial generation (when the track still has the
  // default init patch) or when a prompt edit changed the track's musical role.
  // When pressing Create again on a track that already has MIDI and the same
  // role, preserve the track's existing sound so Create regenerates MIDI
  // without clobbering the sound (use 🎲 Shuffle to change the sound).
  const preserveExistingSound =
    Boolean(track.hasMidi) && (!newRole || !track.role || newRole === track.role);
  let pickedPresetLabel: string | null = null;
  if (!track.instrumentPluginId && !preserveExistingSound) {
    try {
      // Live prompt from panel state → semantic / S&S category+register retrieval.
      const shuffled = await host.shufflePreset(trackId, undefined, { description: track.prompt });
      pickedPresetLabel = shuffled?.presetName ?? null;
    } catch {
      // Non-fatal — track still has MIDI, just default preset
    }
  }

  if (!preserveExistingSound) {
    // Seed baseline sound history before clearing isGenerating so the active preset badge and sound are ready together.
    services.soundHistory.clear(trackId);
    if (pickedPresetLabel && typeof host.getTrackSound === 'function') {
      try {
        const snap = await host.getTrackSound(genDbId);
        if (snap && snap.kind === 'preset') {
          services.soundHistory.record(
            trackId,
            { state: snap.state, stateType: snap.stateType, instrumentId: snap.instrumentId },
            pickedPresetLabel,
          );
        }
      } catch {
        // Non-fatal
      }
    }
  }

  // Update state on success only after both MIDI clip and preset/sound hydration have finished.
  // Seed the piano-roll edit buffer with the freshly generated notes so opening the Edit tab
  // (or tapping mobile Octave -/+) needs no extra round-trip.
  services.updateTrack(trackId, (t) => ({
    ...t,
    isGenerating: false,
    error: null,
    role: newRole,
    hasMidi: true,
    generationProgress: 0,
    editNotes: processedNotes,
    editBars: musicalContext.bars,
    editBpm: musicalContext.bpm,
    editBeatsPerBar: panelQuarterNotesPerBar(musicalContext),
  }));
  services.markEditLoaded(trackId);
  host.showToast('success', 'MIDI generated');
}

// ============================================================================
// The adapter
// ============================================================================

function createSynthGeneratorAdapter(host: PluginHost): GeneratorPanelAdapter {
  return {
    identity: {
      familyKey: 'synth',
      familyLabel: 'Synths',
      trackNamePrefix: 'synth',
      logTag: 'SynthGeneratorPanel',
      accentColor: '#A78BFA',
      transitionAccentColor: '#9333EA',
      placeholderAccentColor: '#3B82F6',
      maxTracks: MAX_TRACKS,
      estimatedGenerationMs: ESTIMATED_GENERATION_MS,
    },
    features: {
      instrumentPicker: true,
      bulkComposePlaceholders: true,
      exportMidi: true,
      transitionDesigner: true,
      importTracks: true,
      // Bus-strip DSP clusters (DUCK + WOB): kick-derived sidechain pump
      // (ghost grids work with no kicks) and tempo-locked motion — filter
      // wobble, amp gate/tremolo, auto-pan. Rendered per-sample in the
      // engine, identical live and bounced.
      busSidechain: true,
      busMotion: true,
      // Alt-tracks: pair two synth tracks as interchangeable ALTERNATIVES
      // (e.g. the same lead with a different preset). They rotate one per
      // loop instead of stacking, and the arranger staggers them across the
      // arrangement. Synth is the first panel to carry this.
      altTracks: true,
    },
    createTrackOptions: () => ({ loadSynth: true }), // the host's built-in synth
    // Native, role-appropriate Surge preset (keeps the default patch on failure).
    applyPortedTrackSound: async (handle: PluginTrackHandle, _role, _source, edit = host) => {
      try {
        await edit.shufflePreset(handle.id);
      } catch {
        /* non-fatal */
      }
    },
    buildSystemPrompt: buildMidiSystemPrompt,
    parseNotesResponse: parseLLMNoteResponse,
    // Surge/raw dual-path serialization shared with the bass panel (SDK).
    sound: createSurgeSoundAdapter(host),
    shuffle: {
      shuffle: async (track: GeneratorTrackState, excludeNames: string[]) => {
        const result = await host.shufflePreset(track.handle.id, excludeNames, {
          description: track.prompt,
        });
        return { appliedName: result.presetName };
      },
      shuffleSimilar: async (track: GeneratorTrackState, excludeNames: string[]) => {
        const result = await host.shufflePreset(track.handle.id, excludeNames, {
          description: track.prompt,
          mode: 'similar',
        });
        return { appliedName: result.presetName };
      },
      isExhaustedError: (err: unknown) =>
        /no presets available/i.test(err instanceof Error ? err.message : String(err)),
    },
    generation: { generate: generateSynthTrack },
  };
}

// ============================================================================
// SynthGeneratorPanel
// ============================================================================

export function SynthGeneratorPanel(props: PluginUIProps): React.ReactElement {
  // Referentially stable adapter — REQUIRED (an unstable adapter re-creates
  // the core's loadTracks every render; the historical render-loop bug).
  const adapter = useMemo(() => createSynthGeneratorAdapter(props.host), [props.host]);
  const core = useGeneratorPanelCore({ ui: props, adapter });
  return <GeneratorPanelShell core={core} />;
}

export default SynthGeneratorPanel;
