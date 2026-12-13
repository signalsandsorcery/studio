/**
 * sas inspect — read-only project / scene / track / history snapshots.
 *
 * Per Anthropic's "separate inspection from mutation" principle, this
 * family is the broad-read half of the agent surface. Output is stable
 * JSON in --json mode (public contract); human mode shows compact
 * summaries.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface InspectChanges {
  project?: { id: string; name: string; activeSceneId: string | null };
  scenes?: Array<{ id: string; name: string }>;
  tracks?: Array<{ id: string; name: string; muted?: boolean; solo?: boolean }>;
  musical_context?: { key: string | null; bpm: number | null; chord_progression: string | null };
  history?: Array<{ id: string; name: string; created_at: string; created_by: string }>;
  scene?: { id: string; name: string };
  track?: { id: string; name: string; muted: boolean; solo: boolean; volume: number; pan: number };
}
type InspectOp = OperationResultLike & { changes?: InspectChanges };

export function registerInspectCommand(program: Command): void {
  const inspect = program
    .command('inspect')
    .description('Read-only views of project / scene / track / history state');

  inspect
    .command('project')
    .description('Snapshot of the current project: scenes, tracks, musical context, history')
    .option(
      '--include <subsections>',
      'Comma-separated list: scenes,tracks,musical_context,renders,history',
      'scenes,tracks,musical_context,renders,history'
    )
    .action(async (opts: { include: string }) => {
      const include = opts.include.split(',').map((s) => s.trim()).filter(Boolean);
      const client = new SASClient(program.opts());
      const envelope = await client.execute<InspectOp>('sas_inspect_project', { include });
      printToolResult<InspectOp>(envelope, (op) => {
        const c = op.changes;
        if (!c) return;
        if (c.project) console.log(`Project: ${c.project.name} (${c.project.id})`);
        if (c.scenes) console.log(`Scenes: ${c.scenes.length}`);
        if (c.tracks) console.log(`Tracks: ${c.tracks.length}`);
        if (c.musical_context) {
          const m = c.musical_context;
          console.log(`Key: ${m.key ?? '—'} · BPM: ${m.bpm ?? '—'}`);
          if (m.chord_progression) console.log(`Chords: ${m.chord_progression}`);
        }
        if (c.history) console.log(`Recent checkpoints: ${c.history.length}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  inspect
    .command('scene [sceneId]')
    .description('Snapshot of one scene (defaults to active scene)')
    .action(async (sceneId: string | undefined) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = sceneId ? { sceneId } : {};
      const envelope = await client.execute<InspectOp>('sas_inspect_scene', params);
      printToolResult<InspectOp>(envelope, (op) => {
        const c = op.changes;
        if (!c) return;
        if (c.scene) console.log(`Scene: ${c.scene.name} (${c.scene.id})`);
        if (c.tracks) {
          for (const t of c.tracks) {
            const flags = [t.muted && 'M', t.solo && 'S'].filter(Boolean).join('');
            console.log(`  • ${t.name}${flags ? ` [${flags}]` : ''}`);
          }
        }
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  inspect
    .command('track <trackId>')
    .description('Snapshot of one track')
    .action(async (trackId: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<InspectOp>('sas_inspect_track', { trackId });
      printToolResult<InspectOp>(envelope, (op) => {
        const t = op.changes?.track;
        if (!t) return;
        console.log(`Track: ${t.name} (${t.id})`);
        console.log(`  mute=${t.muted} solo=${t.solo} vol=${t.volume.toFixed(2)} pan=${t.pan.toFixed(2)}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  inspect
    .command('history')
    .description('List recent checkpoints')
    .option('--limit <n>', 'Max entries to show', (v: string) => parseInt(v, 10), 10)
    .action(async (opts: { limit: number }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<InspectOp>('sas_inspect_history', { limit: opts.limit });
      printToolResult<InspectOp>(envelope, (op) => {
        const h = op.changes?.history ?? [];
        if (h.length === 0) {
          console.log('(no checkpoints)');
          return;
        }
        for (const c of h) {
          console.log(`  ${c.created_at}  ${c.name}  [${c.created_by}]`);
        }
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
