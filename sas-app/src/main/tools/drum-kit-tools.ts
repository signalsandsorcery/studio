/**
 * Drum-kit tools (Phase 2) — put a SPECIFIC sample on a drum track.
 *
 * `dsl_set_drum_kit` is the agent twin of the drum panel's kit picker
 * (`host.setTrackDrumKit`). It routes through the extracted
 * `drum-kit-service.applyDrumKit` — the exact panel path: sampler ensure →
 * cross-machine `reRootSamplePath` → `engine.setSamplerSingleSound` →
 * tracks-row instrument update → the panel's `track:<dbId>:samplePath`
 * restore key (ORIGINAL path) → debounced project save.
 *
 * The `sample` input is EITHER an absolute audio-file path OR a library
 * selector ("808 kick", "tight snare") resolved via `findSampleBySelector`.
 * Selector resolution is tried unless the string looks like a filesystem
 * path.
 *
 * AST/prereq contract (see sas-app/CLAUDE.md): `requireProjectAsync` +
 * `findTrackBySelector` + `findSampleBySelector` are called inline in the
 * handler so the walker records:
 *   dsl_set_drum_kit → ['project_bound', 'track_exists', ...]
 */

import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { findSampleBySelector, findTrackBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Extensions the single-sound drum sampler accepts (mirrors the DrumKit SDK doc). */
const SAMPLE_EXTENSIONS = /\.(wav|aiff?|flac)$/iu;

/** Does the `sample` input look like a filesystem path rather than a library selector? */
function looksLikePath(sample: string): boolean {
  return (
    sample.startsWith('/') ||
    sample.startsWith('~') ||
    sample.startsWith('./') ||
    /^[A-Za-z]:[\\/]/u.test(sample)
  );
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export const dsl_set_drum_kit: ToolDefinition = {
  name: 'dsl_set_drum_kit',
  deferLoading: true,
  emits: ['track:instrument-changed'],
  cli: {
    command: 'track set-drum-kit',
    examples: [
      'sas track set-drum-kit --track Kick --sample "808 kick"',
      'sas run dsl_set_drum_kit -p track=Snare -p sample=/path/to/snare.wav',
    ],
  },
  description: `Put a SPECIFIC drum sample on a track's single-sound drum sampler — the agent equivalent of picking a kit piece in the drum panel. The sample triggers on every note-on, as it was recorded on note 60 and higher or lower on the others; the track's MIDI pattern is untouched.

WHEN TO USE: User names the sound they want ("use the TR-808 kick on the kick track", "put this snare.wav on Snare"). Accepts a sample-library selector ("808 kick", "tight snare" — resolved like search_samples) OR an absolute .wav/.aiff/.flac path.
WHEN NOT TO USE: For "a different random snare" (use the shuffle skills / dsl_shuffle_preset for synth tracks). For pitched multi-zone instruments (instrument sampler — not exposed yet). For synth-track Surge presets (dsl_set_preset).
INPUTS: track="Kick" (selector, required); sample="808 kick" OR "/abs/path/kick.wav" (required).
OUTPUTS: success → { changes: { track, trackId, sampleName, samplePath, resolvedSamplePath } } and emits track:instrument-changed. Failure → 'no_project_bound'; 'track_not_found' / 'clarification_needed' (track selector); 'sample_not_found' / 'clarification_needed' (library selector — try search_samples); 'fs_path_invalid' when an absolute path doesn't exist (import it via the Sample Library settings first); 'unsupported_value' for non-audio extensions; 'engine_unreachable' on sampler failures.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
      },
      sample: {
        type: 'string',
        aliases: ['samplePath', 'sampleId'],
        description: 'Sample-library selector ("808 kick") or absolute .wav/.aiff/.flac path',
      },
    },
    required: ['track', 'sample'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Resolved track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      sampleName: { type: 'string', description: 'Sample file basename now shown as the instrument name' },
      samplePath: { type: 'string', description: 'ORIGINAL sample path (as persisted for cross-machine repair)' },
      resolvedSamplePath: { type: 'string', description: 'Path handed to the engine after re-rooting' },
    },
    required: ['track', 'trackId', 'sampleName', 'samplePath'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'set_drum_kit';
    const trackSelector = params.track as string;
    const sampleInput = params.sample as string;

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackName } = trackGate;

    // ── Resolve the sample: selector first, unless it looks like a path ────
    let samplePath: string;
    if (typeof sampleInput === 'string' && looksLikePath(sampleInput)) {
      const expanded = expandTilde(sampleInput);
      if (!SAMPLE_EXTENSIONS.test(expanded)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `'${sampleInput}' is not a supported audio file — the drum sampler takes .wav, .aif/.aiff, or .flac.`,
          fix: 'Point at a WAV/AIFF/FLAC file, or use a library selector like "808 kick".',
        });
        return {
          success: false,
          action,
          message: 'Unsupported sample file type',
          error: 'Unsupported file extension',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      if (!fsSync.existsSync(expanded)) {
        const remediation = mkRemediation('fs_path_invalid', {
          reason: `Sample file not found at '${expanded}'.`,
          fix: 'Check the path. If the sample lives outside the app\'s sample library, import it via the Sample Library settings first, then reference it by name.',
          cli: `sas run search_samples -p query="${path.basename(expanded)}"`,
          mcp: { tool: 'search_samples', args: { query: path.basename(expanded) } },
        });
        return {
          success: false,
          action,
          message: `Sample file not found: ${expanded}`,
          error: 'Sample path does not exist',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      samplePath = expanded;
    } else {
      const sampleGate = await findSampleBySelector(sampleInput, action);
      if (!sampleGate.ok) return sampleGate.errorResult;
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const dbSample = getSampleLibraryService().getSampleById(sampleGate.sampleId);
      if (!dbSample?.filePath) {
        const remediation = mkRemediation('sample_not_found', {
          reason: `Sample '${sampleGate.sampleFilename}' resolved but its file path is missing from the library index.`,
          fix: 'Re-scan / re-import the sample, or pick another one.',
          cli: `sas sample search "${sampleInput}"`,
          mcp: { tool: 'search_samples', args: { query: sampleInput } },
        });
        return {
          success: false,
          action,
          message: `Sample file path unavailable for '${sampleGate.sampleFilename}'`,
          error: 'Sample record has no file path',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      samplePath = dbSample.filePath;
    }

    // A core project takes core-ui-parity-handlers (tool-core-classification routes it). The rest of this legacy
    // body (the track's music-DB row, the panel restore key, the fill follow) needed the retired music DB (D-672): it
    // answers as getDatabase() did there.
    throw new LegacyDatabaseRetiredError(`${action}: ${trackName} / ${samplePath}`);
  },
};

export const drumKitTools: ToolDefinition[] = [dsl_set_drum_kit];
