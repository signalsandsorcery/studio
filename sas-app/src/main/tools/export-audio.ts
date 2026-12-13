/**
 * export_audio tool (Phase 1d).
 *
 * Renders the active or named scene offline and copies the resulting WAV
 * to a user-specified path. Answers "export this as a WAV" prompts.
 *
 * Pipeline:
 *   1. Project-bound gate
 *   2. Resolve sceneId (active or named)
 *   3. Scene-has-tracks gate
 *   4. Normalize output path (~ → home dir, add .wav if missing)
 *   5. Check parent dir exists (suggest mkdir on miss)
 *   6. Overwrite guard (default off)
 *   7. Render the scene offline via engine.sceneRenderOnly — at the engine's
 *      DEVICE sample rate, for the scene's own bar count, WITHOUT loading the
 *      performance deck (an export must not replace what loop-b is holding)
 *   8. Copy cache WAV → user path
 *
 * Always renders fresh; cache reuse lives in the UI-driven path.
 *
 * The sample rate is load-bearing (2026-09-05 incident). This tool used to
 * render through performanceDeckLoadScene at the engine's 44.1 kHz default.
 * On a 48 kHz device that left the sandboxed plugins prepared at 44.1 kHz
 * once the live graph came back, so LIVE playback returned ~1.5 semitones
 * sharp ("the whole scene is out of key") until the project was reloaded —
 * and the deck, which never resamples, was handed a mismatched file. Every
 * other render path already used getEngineSampleRate(); this one now does too.
 *
 * `excludeTrackIds` keeps tracks OUT of the render through the include-list
 * (SceneRenderer force-unmutes everything, so muting first does nothing) —
 * how the Synth V reference mix leaves its own vocal lanes out.
 *
 * S-591C (D-879): the pipeline above is history. These are the LEGACY handlers: on a core project the registry runs
 * export_audio / export_track_audio / export_midi_bundle as their core handlers (core/core-export-handlers.ts,
 * services/core-scene-export.ts), and no legacy project is ever bound once the music DB is retired (D-672), so each
 * legacy handler stops at its project check. The music-DB bodies are gone; the input checks and the project answer stay.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';

// -----------------------------------------------------------------------------
// Tool
// -----------------------------------------------------------------------------

export const export_audio: ToolDefinition = {
  name: 'export_audio',
  // S-591C: the legacy body that resolved these is gone; the core handler (core-export-handlers.ts) still requires them
  prerequisites: ['project_bound', 'scene_exists'],
  // and answers with a job (startAsyncJob), which the walker can no longer see here.
  manifestAsyncJob: true,
  // Writes a WAV to a user-chosen path outside the app sandbox (may
  // overwrite). Gated behind user approval for agent calls (Phase 3b).
  irreversible: true,
  deferLoading: true,
  cli: {
    command: 'render export',
    examples: [
      'sas render export --output-path /tmp/verse.wav',
      'sas render export --scene-name Verse --output-path /tmp/verse.wav',
    ],
  },
  description: `Render a scene offline and save it as a WAV file at a user-specified path. Single-call answer to "export this as a WAV", "save the beat", "give me a bounce".

WHEN TO USE: User wants a finished audio file of a scene they can drop into another DAW, share, or archive. Pair with list_projects first if the user hasn't made a choice of scene — or pass sceneName explicitly.
WHEN NOT TO USE: For live playback or a quick preview, use play_scene. The existing "Export" UI button handles cache reuse better for repeated exports of the same unchanged scene.
INPUTS: output="~/Desktop/lofi.wav" (required — tilde-expanded, .wav auto-appended if missing), sceneName="Verse" (optional — defaults to active scene), overwrite=false (optional — must be true to overwrite an existing file), excludeTrackIds=["2051"] (optional — engine track ids left OUT of the render; at least one track must remain).
OUTPUTS: success → { changes: { outputPath, sceneName, durationSeconds, fileSizeBytes, sampleRate, loopBars } } — rendered at the engine's device sample rate for the scene's own bar count, never through the performance deck. Failure → { suggestion } pointing at the fix (missing output, bad path, existing file without overwrite, no-project, no-scene, empty scene, render failure, write-permission failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      output: {
        type: 'string',
        description:
          'Output WAV path. Tilde is expanded; .wav extension is auto-appended when missing.',
      },
      sceneName: {
        type: 'string',
        description: 'Scene name or engine id. Defaults to the active scene.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Must be true to overwrite an existing file (default false).',
      },
      excludeTrackIds: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Engine track ids to leave OUT of the render (muting is not enough — the renderer force-unmutes every track). At least one track must remain.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this export depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['output'],
  },
  async handler(params): Promise<OperationResult> {
    const outputRaw = params.output as string | undefined;

    if (!outputRaw || outputRaw.trim() === '') {
      return {
        success: false,
        action: 'export_audio',
        message: 'export_audio requires an output path',
        error: 'missing output',
        suggestion: 'Pass output="~/Desktop/lofi.wav" (or any writable path).',
      };
    }

    // ---- Prerequisite: project ----
    // S-591C (D-879): this tool's legacy body read the bound legacy project and the music DB. No legacy project is ever
    // bound (projectBindingService.getCurrentProject() is null for the whole process once the DB is retired, D-672), and
    // on a core project the registry runs the core handler (core/core-export-handlers.ts), so this is the answer the
    // project check always gave; the body is gone.
    return {
      success: false,
      action: 'export_audio',
      message: 'No project bound',
      error: 'No project bound',
      suggestion:
        'Call create_project (sas run create_project -p name="My Set") to make and bind a fresh project, then retry export_audio.',
      remediation: mkRemediation('no_project_bound', {
        reason: 'export_audio needs a bound project to know which scenes/tracks to render.',
      }),
    };
  },
};

// -----------------------------------------------------------------------------
// export_track_audio — single-track bounce (host exportTrackAudio parity)
// -----------------------------------------------------------------------------

export const export_track_audio: ToolDefinition = {
  name: 'export_track_audio',
  // S-591C: the legacy body that resolved these is gone; the core handler (core-export-handlers.ts) still requires them
  prerequisites: ['project_bound', 'track_exists'],
  // and answers with a job (startAsyncJob), which the walker can no longer see here.
  manifestAsyncJob: true,
  // Writes a WAV to a user-chosen path outside the app sandbox (may
  // overwrite). Gated behind user approval for agent calls, like export_audio.
  irreversible: true,
  deferLoading: true,
  cli: {
    command: 'render export-track',
    examples: [
      'sas run export_track_audio -p track=Bass -p output=~/Desktop/bass.wav',
      'sas run export_track_audio -p track="the lead" -p output=/tmp/lead.wav -p overwrite=true',
    ],
  },
  description: `Render ONE track of its scene to a WAV at a user-specified path — a single-track bounce/stem ("export just the bassline", "give me the drums as a WAV"). Rendered as heard: the track's fader, pan, and FX chain apply; sibling tracks are excluded by the engine's per-track render filter (no mute juggling).

WHEN TO USE: The user wants an isolated stem of one track for another DAW, resampling, or sharing.
WHEN NOT TO USE: For the whole scene use export_audio. For every track of a scene as stems, call this once per track. For a temporary in-app preview use sas_render_preview.
INPUTS: track="Bass" (selector — name, GUID, or engine id), output="~/Desktop/bass.wav" (required — tilde-expanded, .wav auto-appended), overwrite=false (must be true to overwrite an existing file).
OUTPUTS: async job → { jobId }; call wait_for_job. Terminal success → { changes: { track, outputPath, durationSeconds, fileSizeBytes, peakDb? } } (peakDb <= -90 on a track with notes usually means the part is muted or empty — reported, not failed). Failure → remediation (unknown track / bad path / existing file without overwrite / render failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        description: 'Track selector: display name, GUID, or engine track id.',
      },
      output: {
        type: 'string',
        description:
          'Output WAV path. Tilde is expanded; .wav extension is auto-appended when missing.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Must be true to overwrite an existing file (default false).',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this export depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track', 'output'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'export_track_audio';
    const outputRaw = typeof params.output === 'string' ? params.output : '';

    if (!outputRaw.trim()) {
      return {
        success: false,
        action,
        message: 'export_track_audio requires an output path',
        error: 'missing output',
        suggestion: 'Pass output="~/Desktop/bass.wav" (or any writable path).',
      };
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-export-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

// -----------------------------------------------------------------------------
// export_midi_bundle — per-track .mid files zipped to an explicit path
// (host exportTracksAsMidiBundle parity, minus the save dialog)
// -----------------------------------------------------------------------------

export const export_midi_bundle: ToolDefinition = {
  name: 'export_midi_bundle',
  // S-591C: the legacy body that resolved these is gone; the core handler (core-export-handlers.ts) still requires them
  prerequisites: ['project_bound', 'scene_exists'],
  // Writes a zip outside the app sandbox (may overwrite) — approval-gated
  // for agent calls like the other exporters.
  irreversible: true,
  deferLoading: true,
  cli: {
    command: 'render export-midi',
    examples: [
      'sas run export_midi_bundle -p output=~/Desktop/verse-midi.zip',
      'sas run export_midi_bundle -p sceneName=Verse -p output=/tmp/midi.zip -p overwrite=true',
    ],
  },
  description: `Export a scene's MIDI as a zip of per-track .mid files at a user-specified path — "give me the MIDI", "export these parts for Ableton/Logic". Standard MIDI files at the current BPM; the panel's Export-MIDI button minus the save dialog.

WHEN TO USE: The user wants the NOTES (not audio) of a scene's generator tracks for another DAW or archive.
WHEN NOT TO USE: For audio use export_audio (scene) / export_track_audio (one track). For a full Ableton handoff (WAV stems + MIDI + .ablx) use ableton_export_scene. To read notes as JSON in-conversation, use midi_read_notes.
INPUTS: output="~/Desktop/verse-midi.zip" (required — tilde-expanded, .zip auto-appended), sceneName="Verse" (optional — defaults to the active scene), overwrite=false (must be true to overwrite an existing file).
OUTPUTS: success → { changes: { outputPath, sceneName, trackCount, skippedCount, fileSizeBytes } } — skippedCount = tracks with no MIDI notes. Failure → remediation/suggestion (no scene, no generator tracks, nothing has notes, bad path, existing file without overwrite).`,
  inputSchema: {
    type: 'object',
    properties: {
      output: {
        type: 'string',
        description: 'Output zip path. Tilde is expanded; .zip extension is auto-appended when missing.',
      },
      sceneName: {
        type: 'string',
        description: 'Scene name or id. Defaults to the active scene.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Must be true to overwrite an existing file (default false).',
      },
    },
    required: ['output'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'export_midi_bundle';
    const outputRaw = typeof params.output === 'string' ? params.output : '';

    if (!outputRaw.trim()) {
      return {
        success: false,
        action,
        message: 'export_midi_bundle requires an output path',
        error: 'missing output',
        suggestion: 'Pass output="~/Desktop/verse-midi.zip" (or any writable path).',
      };
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-export-handlers.ts), so the gate above always answered; the legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const exportTools: ToolDefinition[] = [
  export_audio,
  export_track_audio,
  export_midi_bundle,
];
