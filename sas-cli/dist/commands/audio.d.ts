/**
 * sas audio — audio device + output routing discovery
 *
 * Wraps the deferred audio_* read-only actions (audio_list_devices,
 * audio_get_routing_config) with intent-mapped Commander subcommands. The
 * actions are deferred (loaded via tool_search by default) but agents prefer
 * the `sas audio <verb>` shape.
 */
import { Command } from 'commander';
export declare function registerAudioCommand(program: Command): void;
//# sourceMappingURL=audio.d.ts.map