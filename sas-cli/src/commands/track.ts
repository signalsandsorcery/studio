/**
 * sas track — track management
 *
 * Dispatches via /api/v1/execute → ToolRegistry. The CLI accepts either an
 * engine track id or a track display name; the underlying tools resolve
 * the selector via findTrackBySelector.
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

interface TrackListChanges {
  tracks: Array<{ id: string; name?: string; role?: string; sceneId?: string }>;
}
type TrackListOp = OperationResultLike & { changes?: TrackListChanges };

export function registerTrackCommand(program: Command): void {
  const track = program
    .command('track')
    .description('Per-track mixer: list, volume, pan, mute, solo, rename, create, delete');

  // ── list ────────────────────────────────────────────────────────────
  track
    .command('list')
    .description('List tracks (optionally filtered to a scene)')
    .option('--scene <id>', 'Restrict to a single scene (selector: name or engine id)')
    .action(async (opts: { scene?: string }) => {
      const client = new SASClient(program.opts());
      const params: Record<string, unknown> = {};
      if (opts.scene) params.sceneId = opts.scene;
      const envelope = await client.execute<TrackListOp>('dsl_list_tracks', params);
      printToolResult<TrackListOp>(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const tracks = op.changes?.tracks ?? [];
        if (tracks.length === 0) {
          console.log('(no tracks)');
          return;
        }
        const rows = tracks.map((t) => ({
          id: String(t.id ?? '').slice(0, 8),
          name: t.name ?? '—',
          role: t.role ?? '—',
          scene: t.sceneId ? String(t.sceneId).slice(0, 8) : '—',
        }));
        printTable(rows, ['id', 'name', 'role', 'scene']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── mute ────────────────────────────────────────────────────────────
  track
    .command('mute <trackId>')
    .description('Mute or unmute a track')
    .option('--unmute', 'Unmute instead of mute')
    .action(async (trackId: string, opts: { unmute?: boolean }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('dsl_track_mute', {
        trackId,
        mute: !opts.unmute,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── solo ────────────────────────────────────────────────────────────
  track
    .command('solo <trackId>')
    .description('Solo or unsolo a track')
    .option('--off', 'Unsolo')
    .action(async (trackId: string, opts: { off?: boolean }) => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('dsl_track_solo', {
        trackId,
        solo: !opts.off,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── volume ──────────────────────────────────────────────────────────
  track
    .command('volume <trackId> <level>')
    .description('Set track volume (linear fader 0.0 - 1.0)')
    .action(async (trackId: string, level: string) => {
      const volume = parseFloat(level);
      if (isNaN(volume) || volume < 0 || volume > 1) {
        console.error('Volume must be 0.0 - 1.0');
        process.exit(2);
      }
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('dsl_track_volume', {
        trackId,
        volume,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });
}
