/**
 * sas generate — AI generation commands
 *
 * The original `bulk-add` REST endpoint was never implemented in the API
 * server. The replacement is the `compose_scene` workflow tool (creates a
 * new scene populated with AI-generated tracks) or `add_instrument` (adds
 * one track to an existing scene). Both are dispatched via /api/v1/execute.
 *
 * This command keeps a thin shim that forwards to compose_scene and prints
 * a discoverability hint. Use `sas help compose_scene` for the full schema.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface ComposeChanges {
  sceneId?: string;
  sceneName?: string;
  tracksCreated?: number;
}
type ComposeOp = OperationResultLike & { changes?: ComposeChanges };

interface GenerateTrackChanges {
  sceneId?: string;
  sceneCreated?: boolean;
  trackId?: string;
  trackName?: string;
  role?: string;
  notesGenerated?: number | null;
}
type GenerateTrackOp = OperationResultLike & { changes?: GenerateTrackChanges };

interface GenerateTrackOpts {
  role: string;
  prompt: string;
  name?: string;
  sceneName?: string;
  bpm?: number;
  key?: string;
  mode?: string;
  bars?: number;
}

export function registerGenerateCommand(program: Command): void {
  const generate = program
    .command('generate')
    .description('AI-powered generation (MIDI, tracks)');

  generate
    .command('bulk-add')
    .description('Use compose_scene to create a populated scene (legacy alias)')
    .requiredOption('--scene-name <name>', 'Name for the new scene to be created')
    .option('--description <prompt>', 'Free-text composition prompt', 'lo-fi hip hop loop')
    .action(async (opts: { sceneName: string; description: string }) => {
      console.error(
        "[deprecated] 'sas generate bulk-add' has shifted from add-to-existing to compose-new.",
      );
      console.error(
        "  This shim calls compose_scene. For per-track control or to add to an existing scene,",
      );
      console.error(
        "  use 'sas run compose_scene --json-body \\'{...}\\'' or 'sas run add_instrument -p sceneId=... -p ...'.",
      );
      const client = new SASClient(program.opts());
      const envelope = await client.execute<ComposeOp>('compose_scene', {
        description: opts.description,
        sceneName: opts.sceneName,
      });
      printToolResult<ComposeOp>(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── track ───────────────────────────────────────────────────────────
  // Hand-written shortcut for the `generate_track` composite. Mirrors
  // the `cli.command: 'generate track'` metadata advertised by the tool.
  // First-turn primitive for "generate a bassline" / "give me drums" —
  // bundles project check, scene auto-creation, track creation, optional
  // musical context, and MIDI generation atomically.
  generate
    .command('track')
    .description(
      'Atomically create + generate MIDI for a track (auto-creates a scene if none active)'
    )
    .requiredOption('--role <role>', 'Track role (bass, drums, keys, lead, pads, ...)')
    .requiredOption('--prompt <prompt>', 'Natural-language description of what to generate')
    .option('--name <name>', 'Display name for the track (defaults to capitalized role)')
    .option('--scene-name <name>', 'Name for the scene to create when none is active')
    .option('--bpm <bpm>', 'Tempo in BPM', (v: string) => Number(v))
    .option('--key <key>', 'Musical key (e.g. "A")')
    .option('--mode <mode>', 'Mode ("minor", "major", ...)')
    .option('--bars <bars>', 'Length in bars (1-32)', (v: string) => Number(v))
    .action(async (opts: GenerateTrackOpts) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = {
        role: opts.role,
        prompt: opts.prompt,
      };
      if (opts.name !== undefined) params.name = opts.name;
      if (opts.sceneName !== undefined) params.sceneName = opts.sceneName;
      if (opts.bpm !== undefined) params.bpm = opts.bpm;
      if (opts.key !== undefined) params.key = opts.key;
      if (opts.mode !== undefined) params.mode = opts.mode;
      if (opts.bars !== undefined) params.bars = opts.bars;
      const envelope = await client.execute<GenerateTrackOp>('generate_track', params);
      printToolResult<GenerateTrackOp>(envelope, (op) => {
        const c = op.changes;
        console.log(op.message ?? `Generated ${opts.role} track`);
        if (c?.sceneId) console.log(`  sceneId: ${c.sceneId}`);
        if (c?.sceneCreated) console.log(`  sceneCreated: yes`);
        if (c?.trackId) console.log(`  trackId: ${c.trackId}`);
        if (c?.trackName) console.log(`  trackName: ${c.trackName}`);
        if (c?.notesGenerated != null) console.log(`  notesGenerated: ${c.notesGenerated}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
