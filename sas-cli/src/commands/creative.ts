/**
 * sas-cli — Phase 5C creative composite shortcuts.
 *
 *   sas make beat            → make_beat composite (typed scene_create plan)
 *   sas revise track <id>    → revise_track composite (track_revise plan)
 *   sas revise scene         → revise_scene composite (eager-expand plan)
 *   sas summarize project    → summarize_project (read-only prose)
 *
 * Every shortcut dispatches through POST /api/v1/execute → ToolRegistry,
 * just like the auto-generated `sas run <action>` fallback. Hand-written
 * here so users get friendly flag names instead of `-p key=value` plumbing.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

// ---------------------------------------------------------------------------
// Shared envelope shapes — the composites all return either { mode:
// 'plan_only', plan } or { mode: 'applied', plan, checkpoint?, appliedSteps,
// totalSteps }, plus optional revisedRoles for revise_scene.
// ---------------------------------------------------------------------------

interface CompositeChanges {
  mode?: 'plan_only' | 'applied';
  plan?: { id: string; type: string; steps?: Array<{ label?: string; type: string }> };
  checkpoint?: string;
  appliedSteps?: number;
  totalSteps?: number;
  revisedRoles?: string[];
  // make_beat / revise_* surface validation errors here on plan_invalid.
  validationErrors?: Array<{ path: string; code: string; message: string }>;
}
type CompositeOp = OperationResultLike & { changes?: CompositeChanges };

interface SummarizeChanges {
  summary: string;
  verbosity: 'concise' | 'detailed';
  counts: { scenes: number; tracks: number; checkpoints: number };
}
type SummarizeOp = OperationResultLike & { changes?: SummarizeChanges };

// ---------------------------------------------------------------------------
// Renderers — printable output for human mode (JSON mode goes through
// printToolResult's verbatim envelope branch).
// ---------------------------------------------------------------------------

function renderComposite(op: CompositeOp): void {
  const c = op.changes;
  if (!c) return;
  if (c.mode === 'plan_only' && c.plan) {
    console.log(`Plan: ${c.plan.id}`);
    console.log(`Type: ${c.plan.type}`);
    console.log(`Steps:`);
    for (const s of c.plan.steps ?? []) {
      console.log(`  • ${s.label ?? s.type}`);
    }
    console.log('');
    console.log('(planOnly=true — not applied. Pipe to `sas apply -` to mutate.)');
    return;
  }
  if (c.mode === 'applied' && c.plan) {
    console.log(`Applied ${c.appliedSteps ?? 0}/${c.totalSteps ?? 0} steps · plan=${c.plan.id}`);
    if (c.checkpoint) console.log(`Checkpoint: ${c.checkpoint}`);
    if (c.revisedRoles && c.revisedRoles.length > 0) {
      console.log(`Revised roles: ${c.revisedRoles.join(', ')}`);
    }
  }
}

// ---------------------------------------------------------------------------
// sas make beat
// ---------------------------------------------------------------------------

export function registerMakeCommand(program: Command): void {
  const make = program
    .command('make')
    .description(
      'Generate musical content from a vibe. Use when the user says "make me a beat", "create a vibe scene", or "generate something X".',
    );
  make.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas make beat --vibe "chill lo-fi"\n` +
      `  sas make beat --vibe "driving techno" --bars 8 --bpm 128\n` +
      `  sas make beat --vibe "dark dnb" --plan-only        # preview without applying\n` +
      `\nWhen the user says...                       run...\n` +
      `  "make me a beat"                            sas make beat --vibe <description>\n` +
      `  "create a vibe scene"                       sas make beat --vibe <description>\n` +
      `  "show me the plan first" / "dry run"        sas make beat --vibe ... --plan-only\n`,
  );

  make
    .command('beat')
    .description('Create a fresh scene + N tracks + per-role MIDI from a vibe')
    .option('--vibe <text>', 'Free-text vibe seed (e.g. "chill lo-fi")')
    .option('--scene-name <name>', 'Override the auto-generated scene name')
    .option('--bars <n>', 'Bar count (default 4)', (v: string) => Number(v))
    .option('--bpm <bpm>', 'Project tempo override', (v: string) => Number(v))
    .option('--key <key>', 'Musical key, e.g. "A minor"')
    .option('--roles <roles>', "Comma-separated roles (default 'kicks,bass,keys')")
    .option('--plan-only', 'Emit the plan; do NOT apply')
    .option('--checkpoint <name>', 'Override the auto-checkpoint name')
    .option('--skip-checkpoint', 'Skip auto-checkpoint (caller handles undo)')
    .action(
      async (opts: {
        vibe?: string;
        sceneName?: string;
        bars?: number;
        bpm?: number;
        key?: string;
        roles?: string;
        planOnly?: boolean;
        checkpoint?: string;
        skipCheckpoint?: boolean;
      }) => {
        const client = new SASClient(program.opts());
        const params: Record<string, unknown> = {};
        if (opts.vibe) params.vibe = opts.vibe;
        if (opts.sceneName) params.sceneName = opts.sceneName;
        if (opts.bars !== undefined) params.bars = opts.bars;
        if (opts.bpm !== undefined) params.bpm = opts.bpm;
        if (opts.key) params.key = opts.key;
        if (opts.roles) {
          params.roles = opts.roles.split(',').map((r) => r.trim()).filter(Boolean);
        }
        if (opts.planOnly) params.planOnly = true;
        if (opts.checkpoint) params.checkpointName = opts.checkpoint;
        if (opts.skipCheckpoint) params.skipCheckpoint = true;

        const envelope = await client.execute<CompositeOp>('make_beat', params);
        printToolResult<CompositeOp>(envelope, renderComposite);
        process.exit(exitCodeFromToolResult(envelope));
      },
    );
}

// ---------------------------------------------------------------------------
// sas revise track / scene
// ---------------------------------------------------------------------------

export function registerReviseCommand(program: Command): void {
  const revise = program
    .command('revise')
    .description(
      'Iterate on existing tracks or scenes. Use when the user says "revise this", "make it darker/brighter", "rework the scene", or any direction-style prompt on existing content.',
    );
  revise.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas revise track <trackId> --direction "darker"\n` +
      `  sas revise track <trackId> --direction "more syncopated" --lock key,register\n` +
      `  sas revise scene --direction "jazzier" --scope harmony\n` +
      `  sas revise scene --direction "punchier" --plan-only\n` +
      `\nWhen the user says...                       run...\n` +
      `  "revise this track" / "make it X"           sas revise track <id> --direction "..."\n` +
      `  "rework the scene" / "redo the section"     sas revise scene --direction "..."\n` +
      `  "just the harmony / just the rhythm"        sas revise scene --scope harmony   (or rhythm)\n` +
      `  "show me the plan first"                    add --plan-only to either subcommand\n`,
  );

  revise
    .command('track <trackId>')
    .description('Revise an existing track in place')
    .option('--direction <text>', 'Free-text direction, e.g. "darker"')
    .option(
      '--lock <subset>',
      "Comma-separated locks: 'key,rhythm,register' (preserved from prior MIDI)",
    )
    .option('--role <role>', 'Override the recorded role for prompt composition')
    .option('--bars <n>', 'Bar count override', (v: string) => Number(v))
    .option('--prior-summary <text>', 'Optional summary of existing MIDI to prime the LLM')
    .option('--plan-only', 'Emit the plan; do NOT apply')
    .option('--checkpoint <name>', 'Override the auto-checkpoint name')
    .option('--skip-checkpoint', 'Skip auto-checkpoint (caller handles undo)')
    .action(
      async (
        trackId: string,
        opts: {
          direction?: string;
          lock?: string;
          role?: string;
          bars?: number;
          priorSummary?: string;
          planOnly?: boolean;
          checkpoint?: string;
          skipCheckpoint?: boolean;
        },
      ) => {
        if (!opts.direction) {
          console.error('Error: --direction is required (free-text revision direction).');
          process.exit(2);
        }
        const client = new SASClient(program.opts());
        const params: Record<string, unknown> = {
          trackId,
          direction: opts.direction,
        };
        if (opts.lock) {
          params.lock = opts.lock.split(',').map((s) => s.trim()).filter(Boolean);
        }
        if (opts.role) params.role = opts.role;
        if (opts.bars !== undefined) params.bars = opts.bars;
        if (opts.priorSummary) params.priorMidiSummary = opts.priorSummary;
        if (opts.planOnly) params.planOnly = true;
        if (opts.checkpoint) params.checkpointName = opts.checkpoint;
        if (opts.skipCheckpoint) params.skipCheckpoint = true;

        const envelope = await client.execute<CompositeOp>('revise_track', params);
        printToolResult<CompositeOp>(envelope, renderComposite);
        process.exit(exitCodeFromToolResult(envelope));
      },
    );

  revise
    .command('scene')
    .description('Revise every track in a scene (filtered by scope)')
    .option('--scene-id <id>', 'Scene to revise (default: active scene)')
    .option('--direction <text>', 'Free-text direction, e.g. "darker"')
    .option('--scope <scope>', "'all' | 'harmony' | 'rhythm' (default 'all')")
    .option('--bars <n>', 'Bar count override per generation step', (v: string) => Number(v))
    .option('--plan-only', 'Emit the plan; do NOT apply')
    .option('--checkpoint <name>', 'Override the auto-checkpoint name')
    .option('--skip-checkpoint', 'Skip auto-checkpoint (caller handles undo)')
    .action(
      async (opts: {
        sceneId?: string;
        direction?: string;
        scope?: string;
        bars?: number;
        planOnly?: boolean;
        checkpoint?: string;
        skipCheckpoint?: boolean;
      }) => {
        if (!opts.direction) {
          console.error('Error: --direction is required (free-text revision direction).');
          process.exit(2);
        }
        const client = new SASClient(program.opts());
        const params: Record<string, unknown> = { direction: opts.direction };
        if (opts.sceneId) params.sceneId = opts.sceneId;
        if (opts.scope) params.scope = opts.scope;
        if (opts.bars !== undefined) params.bars = opts.bars;
        if (opts.planOnly) params.planOnly = true;
        if (opts.checkpoint) params.checkpointName = opts.checkpoint;
        if (opts.skipCheckpoint) params.skipCheckpoint = true;

        const envelope = await client.execute<CompositeOp>('revise_scene', params);
        printToolResult<CompositeOp>(envelope, renderComposite);
        process.exit(exitCodeFromToolResult(envelope));
      },
    );
}

// ---------------------------------------------------------------------------
// sas summarize project
// ---------------------------------------------------------------------------

export function registerSummarizeCommand(program: Command): void {
  const summarize = program
    .command('summarize')
    .description('Read-only summaries of project state');

  summarize
    .command('project')
    .description('Free-text summary of the current project')
    .option('--verbosity <v>', "'concise' (default) or 'detailed'")
    .action(async (opts: { verbosity?: string }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = {};
      if (opts.verbosity) params.verbosity = opts.verbosity;
      const envelope = await client.execute<SummarizeOp>('summarize_project', params);
      printToolResult<SummarizeOp>(envelope, (op) => {
        const c = op.changes;
        if (!c) return;
        console.log(c.summary);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
