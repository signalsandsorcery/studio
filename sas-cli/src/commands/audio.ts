/**
 * sas audio — audio device + output routing discovery
 *
 * Wraps the deferred audio_* read-only actions (audio_list_devices,
 * audio_get_routing_config) with intent-mapped Commander subcommands. The
 * actions are deferred (loaded via tool_search by default) but agents prefer
 * the `sas audio <verb>` shape.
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

interface DeviceEntry {
  id: string;
  name: string;
  channelCount?: number;
  isDefault?: boolean;
}
interface DevicesChanges {
  devices?: DeviceEntry[];
}
type DevicesOp = OperationResultLike & { changes?: DevicesChanges };

interface RoutingConfigChanges {
  config?: {
    outputDeviceId?: string;
    outputPair?: { left: number; right: number };
  };
}
type RoutingConfigOp = OperationResultLike & { changes?: RoutingConfigChanges };

export function registerAudioCommand(program: Command): void {
  const audio = program
    .command('audio')
    .description(
      'Audio device + routing inspection. Use when the user asks "what audio devices are available", "which output am I using", or "which channels is it playing on".',
    );
  audio.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas audio devices                  # list output + input devices\n` +
      `  sas audio routing-config           # output device + the one output channel pair\n`,
  );

  // ── devices ─────────────────────────────────────────────────────────
  audio
    .command('devices')
    .description('List audio output + input devices known to the engine')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<DevicesOp>('audio_list_devices', {});
      printToolResult<DevicesOp>(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const devices = op.changes?.devices ?? [];
        if (devices.length === 0) {
          console.log('(no devices)');
          return;
        }
        const rows = devices.map((d) => ({
          id: String(d.id ?? '').slice(0, 32),
          name: d.name,
          channels: d.channelCount != null ? String(d.channelCount) : '—',
          default: d.isDefault ? 'yes' : '',
        }));
        printTable(rows, ['id', 'name', 'channels', 'default']);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── routing-config ──────────────────────────────────────────────────
  audio
    .command('routing-config')
    .description('Print the audio routing config (output device + the one output channel pair everything plays on)')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<RoutingConfigOp>('audio_get_routing_config', {});
      printToolResult<RoutingConfigOp>(envelope, (op) => {
        if (isJsonMode()) {
          console.log(JSON.stringify(op, null, 2));
          return;
        }
        const config = op.changes?.config;
        const pair = config?.outputPair;
        console.log(`output device: ${config?.outputDeviceId || '(current device)'}`);
        console.log(`output channels: ${pair ? `${pair.left}-${pair.right}` : 'unknown'}`);
      });
      process.exit(exitCodeFromToolResult(envelope));
    });
}
