/**
 * sas scene — scene management
 *
 * All commands dispatch through POST /api/v1/execute → ToolRegistry, the
 * single canonical entry point for state mutations (see sas-app
 * docs-ai-planning/ai-orchestration-design.md §23.2). Avoid direct REST
 * routes — the API server doesn't define them.
 */

import { Command } from 'commander';
import { SASClient } from '../client';
import {
  printToolResult,
  printTable,
  isJsonMode,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';

interface SceneListChanges {
  scenes: Array<{ id: string; name: string }>;
}
type SceneListOp = OperationResultLike & { changes?: SceneListChanges };

interface SceneCreateChanges {
  sceneId: string;
  dbSceneId?: string;
  name: string;
  barLength?: number;
  created?: boolean;
}
type SceneCreateOp = OperationResultLike & { changes?: SceneCreateChanges };

interface SceneBarsChanges {
  sceneId: string;
  sceneName?: string;
  barLength: number;
  chordProgressionCleared?: boolean;
}
type SceneBarsOp = OperationResultLike & { changes?: SceneBarsChanges };

export function registerSceneCommand(program: Command): void {
  const scene = program
    .command('scene')
    .description('Scene management');

  // ── list ────────────────────────────────────────────────────────────
  scene
    .command('list')
    .description('List all scenes in the current project')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<SceneListOp>('scene_get_all');
      printToolResult<SceneListOp>(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const scenes = op.changes?.scenes ?? [];
        if (scenes.length === 0) {
          console.log('(no scenes)');
          return;
        }
        const rows = scenes.map((s) => ({
          id: s.id.slice(0, 8),
          name: s.name,
        }));
        printTable(rows, ['id', 'name']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── create ──────────────────────────────────────────────────────────
  scene
    .command('create <name>')
    .description('Create a new scene')
    .option('--bars <bars>', 'Loop length in bars (2, 4, 8, or 16)', (v: string) => Number(v))
    .action(async (name: string, opts: { bars?: number }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = { name };
      if (opts.bars !== undefined) params.barLength = opts.bars;
      const envelope = await client.execute<SceneCreateOp>('scene_create', params);
      printToolResult<SceneCreateOp>(envelope, (op) => {
        const c = op.changes;
        console.log(op.message ?? `Created scene '${name}'`);
        if (c?.sceneId) console.log(`  sceneId: ${c.sceneId}`);
        if (c?.dbSceneId) console.log(`  dbSceneId: ${c.dbSceneId}`);
        if (c?.barLength) console.log(`  bars: ${c.barLength}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── delete ──────────────────────────────────────────────────────────
  scene
    .command('delete <id>')
    .description('Delete a scene')
    .action(async (id: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('scene_delete', {
        sceneId: id,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── tracks ──────────────────────────────────────────────────────────
  scene
    .command('tracks <id>')
    .description('List tracks in a scene')
    .action(async (id: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('scene_get_tracks', {
        sceneId: id,
      });
      printToolResult(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const tracks = (op.changes?.tracks as Array<Record<string, unknown>> | undefined) ?? [];
        if (tracks.length === 0) {
          console.log('(no tracks)');
          return;
        }
        const rows = tracks.map((t) => ({
          id: String(t.id ?? '').slice(0, 8),
          name: String(t.name ?? '—'),
          role: String(t.role ?? '—'),
        }));
        printTable(rows, ['id', 'name', 'role']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── get-bars ────────────────────────────────────────────────────────
  scene
    .command('get-bars <id>')
    .description('Read the loop length (in bars) of a scene')
    .action(async (id: string) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<SceneBarsOp>('scene_get_bars', {
        sceneId: id,
      });
      printToolResult<SceneBarsOp>(envelope, (op) => {
        const bars = op.changes?.barLength;
        const sceneName = op.changes?.sceneName ?? id;
        console.log(`${sceneName}: ${bars} bars`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── set-bars ────────────────────────────────────────────────────────
  scene
    .command('set-bars <id> <bars>')
    .description('Change the loop length of a scene (2, 4, 8, or 16). Refuses if the scene already has tracks.')
    .action(async (id: string, barsRaw: string) => {
      const client = new SASClient(program.opts());
      const barLength = Number(barsRaw);
      const envelope = await client.execute<SceneBarsOp>('scene_set_bars', {
        sceneId: id,
        barLength,
      });
      printToolResult<SceneBarsOp>(envelope, (op) => {
        console.log(op.message ?? 'OK');
        if (op.changes?.chordProgressionCleared) {
          console.log('  (chord progression was cleared — regenerate with set_musical_context if needed)');
        }
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
