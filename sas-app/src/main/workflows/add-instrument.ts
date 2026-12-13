/**
 * add_instrument — single-track composite tool.
 *
 * One-call flow: gate (active scene) → create track → generate MIDI →
 * rollback (delete track) on failure. The single-track analogue of
 * compose_scene.
 *
 * Structure mirrors compose_scene but without the per-track subagent
 * loop — we're only ever creating one track, so partial success isn't
 * a thing. Any MIDI-generation failure triggers rollback.
 */

import { WorkflowEngine, type WorkflowDefinition } from '../services/workflow-engine';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { createTrackWithEngine } from '../services/track-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { generateMidi } from '../tools/generation-midi-tools';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { allOf, projectBound, activeSceneResolved } from './gates';

export interface AddInstrumentInput {
  name: string;
  role: string;
  prompt: string;
  bars?: number;
  key?: string;
  mode?: string;
}

// -----------------------------------------------------------------------------
// Workflow definition
// -----------------------------------------------------------------------------

export const addInstrumentWorkflow: WorkflowDefinition = {
  id: 'add_instrument',
  name: 'Add Instrument',
  onError: 'rollback',
  steps: [
    {
      id: 'check_scene',
      gate: allOf(projectBound(), activeSceneResolved()),
      execute: async () => {
        const project = projectBindingService.getCurrentProject()!;
        return {
          success: true,
          data: { sceneId: project.activeSceneId },
        };
      },
    },

    {
      id: 'create_track',
      execute: async (ctx) => {
        const input = ctx.inputs as unknown as AddInstrumentInput;
        const sceneStep = ctx.stepOutputs.get('check_scene');
        const sceneId = sceneStep?.data?.sceneId as string;

        try {
          const result = await createTrackWithEngine({
            name: input.name,
            role: input.role,
            engineSceneId: sceneId,
            prompt: input.prompt,
          });
          return {
            success: true,
            data: {
              trackId: result.engineTrackId,
              trackName: result.trackName,
              sceneId,
            },
            events: [
              makeDomainEvent('track:created', {
                sceneId,
                trackId: result.engineTrackId,
                engineTrackId: result.engineTrackId,
                role: input.role,
                displayName: result.trackName,
                kind: 'synth',
              }),
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { success: false, error: `create_track: ${msg}` };
        }
      },
      compensate: async (ctx) => {
        const step = ctx.stepOutputs.get('create_track');
        const trackId = step?.data?.trackId as string | undefined;
        if (!trackId) return;
        try {
          const engine = await getSharedEngine();
          await engine.deleteTrack(trackId);
        } catch {
          // best effort
        }
      },
    },

    {
      id: 'generate_midi',
      execute: async (ctx) => {
        const input = ctx.inputs as unknown as AddInstrumentInput;
        const trackStep = ctx.stepOutputs.get('create_track');
        const trackId = trackStep?.data?.trackId as string;
        const trackName = trackStep?.data?.trackName as string;

        try {
          const result: OperationResult = await generateMidi({
            track: trackName,
            trackGuid: trackId,
            role: input.role,
            description: input.prompt,
            style: input.prompt,
            bars: input.bars,
            key: input.key,
            mode: input.mode,
          });
          if (!result.success) {
            return {
              success: false,
              error: result.error ?? result.message ?? 'unknown generation failure',
            };
          }
          return {
            success: true,
            data: { notesGenerated: result.changes?.notes_generated ?? null },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { success: false, error: msg };
        }
      },
    },
  ],
};

// -----------------------------------------------------------------------------
// Facade — shapes the engine's technical result into the agent envelope
// -----------------------------------------------------------------------------

export async function runAddInstrument(input: AddInstrumentInput): Promise<OperationResult> {
  const engine = new WorkflowEngine();
  const raw = await engine.execute(addInstrumentWorkflow, input as unknown as Record<string, unknown>);

  if (raw.success) {
    const trackStep = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.create_track;
    const midiStep = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.generate_midi;
    const summary = `Added ${input.role} track '${input.name}' with generated MIDI`;
    const childEvents = raw.events ?? [];
    return {
      success: true,
      action: 'add_instrument',
      message: summary,
      changes: {
        trackName: trackStep?.data?.trackName ?? input.name,
        role: input.role,
        trackId: trackStep?.data?.trackId ?? null,
        notesGenerated: midiStep?.data?.notesGenerated ?? null,
      },
      events: [
        ...childEvents,
        makeDomainEvent('workflow:completed', {
          workflow: 'add_instrument',
          success: true,
          childEventCount: childEvents.length,
          summary,
        }),
      ],
    };
  }

  const failedStep = raw.changes?.failedStep as string | undefined;
  const reason = raw.error ?? 'unknown failure';
  let suggestion: string | undefined;
  if (reason.includes('No project bound')) {
    suggestion =
      'Call create_project (sas run create_project -p name="My Set") to make and bind a fresh project, then retry add_instrument.';
  } else if (reason.includes('No active scene')) {
    suggestion = 'Call scene_create or scene_activate first.';
  } else if (failedStep === 'create_track') {
    suggestion =
      'Track creation failed. Check the engine is reachable and try again with a different name.';
  } else if (failedStep === 'generate_midi') {
    suggestion =
      'MIDI generation failed. Try again with a simpler prompt, or use dsl_track_create + dsl_generate_midi separately so you can iterate.';
  }

  return {
    success: false,
    action: 'add_instrument',
    message: `add_instrument failed at step '${failedStep ?? 'unknown'}'`,
    error: reason.startsWith('No project bound')
      ? 'No project bound'
      : reason.startsWith('No active scene')
      ? 'No active scene'
      : reason,
    suggestion,
    changes: { failedStep, ...(raw.changes ?? {}) },
    events: [
      makeDomainEvent('workflow:completed', {
        workflow: 'add_instrument',
        success: false,
        childEventCount: raw.events?.length ?? 0,
        summary: `Failed at step '${failedStep ?? 'unknown'}'`,
      }),
    ],
  };
}
