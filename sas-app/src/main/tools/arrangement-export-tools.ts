/**
 * The LOCAL arrangement's final export (S-062, plan §8): the Mix, a mastered
 * file, panel stems, editable pre-bus stems and the Ableton hand-off, rendered
 * OFFLINE from the engine's Arrangement Edit (render jobs), never a live
 * capture, with the master monitor chain excluded.
 *
 * The Export dialog in arrange mode calls these same tools over
 * `tools:execute` — one surface for the UI, agents, HTTP and MCP. Progress
 * comes from get_job_status / wait_for_job on the returned jobId.
 */
import { cutText } from '../../shared/cut-text';
import { insideStudioRefusal } from '../services/studio-folder';
import * as os from 'os';
import * as path from 'path';

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import {
  DEFAULT_EXPORT_OPTIONS,
  FIXED_TAIL_RANGE,
  MASTER_PRESETS,
  TAIL_CAP_SECONDS,
  type ArrangementExportOptions,
  type ExportTail,
  type MasterPreset,
} from '../services/arranger/arrangement-export-plan';
import { requireProjectAsync } from './lib/prerequisites';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';

export type ExportOutput = 'mix' | 'master' | 'stems' | 'editableStems' | 'ableton' | 'stempack' | 'sasplay';
const OUTPUTS: readonly ExportOutput[] = ['mix', 'master', 'stems', 'editableStems', 'ableton', 'stempack', 'sasplay'];
const PRESETS: readonly MasterPreset[] = ['streaming', 'loud', 'custom'];
const RATES = [44100, 48000, 96000] as const;

/** sas-audio-tool master's accepted ranges. */
export const TARGET_LUFS_RANGE = { min: -60, max: -1 } as const;
export const CEILING_DBTP_RANGE = { min: -20, max: 0 } as const;

export type ParsedExportParams =
  | { ok: true; options: ArrangementExportOptions }
  | { ok: false; message: string };

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * The `outputs` asked for, one name each: a list, or the names in one text (`-p outputs=master,stems`), also inside a list.
 * Undefined when none are named; null when it is neither.
 */
export function namedOutputs(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  const given: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (!given.every((o): o is string => typeof o === 'string')) return null;
  return given.flatMap((o) => o.split(',')).map((o) => o.trim()).filter((o) => o !== '');
}

/** Tool params → export options (pure; the dialog sends the same shape). */
export function parseExportParams(params: Record<string, unknown>, defaultDestination: string): ParsedExportParams {
  const outputs = new Set<ExportOutput>();
  const named = namedOutputs(params.outputs);
  if (named !== undefined) {
    const unknown = named?.filter((o) => !(OUTPUTS as readonly string[]).includes(o));
    if (!named || !unknown || unknown.length > 0) {
      return { ok: false, message: `outputs must be a list of: ${OUTPUTS.join(', ')}.${unknown?.length ? ` Not known: ${unknown.join(', ')}.` : ''}` };
    }
    for (const o of named as ExportOutput[]) outputs.add(o);
  } else {
    if (DEFAULT_EXPORT_OPTIONS.mix) outputs.add('mix');
    if (DEFAULT_EXPORT_OPTIONS.master) outputs.add('master');
  }
  for (const flag of ['stems', 'editableStems', 'ableton', 'stempack'] as const) {
    if (params[flag] === true) outputs.add(flag);
    if (params[flag] === false) outputs.delete(flag);
  }
  if (outputs.size === 0) return { ok: false, message: `Choose at least one output (${OUTPUTS.join(', ')}).` };

  const targetLufs = num(params.targetLufs ?? params.target);
  const ceilingDbtp = num(params.ceilingDbtp ?? params.ceiling);
  if ((params.targetLufs ?? params.target) !== undefined && targetLufs === undefined) return { ok: false, message: 'targetLufs must be a number.' };
  if ((params.ceilingDbtp ?? params.ceiling) !== undefined && ceilingDbtp === undefined) return { ok: false, message: 'ceilingDbtp must be a number.' };
  if (targetLufs !== undefined && (targetLufs < TARGET_LUFS_RANGE.min || targetLufs > TARGET_LUFS_RANGE.max)) {
    return { ok: false, message: `targetLufs must be in [${TARGET_LUFS_RANGE.min}, ${TARGET_LUFS_RANGE.max}] LUFS.` };
  }
  if (ceilingDbtp !== undefined && (ceilingDbtp < CEILING_DBTP_RANGE.min || ceilingDbtp > CEILING_DBTP_RANGE.max)) {
    return { ok: false, message: `ceilingDbtp must be in [${CEILING_DBTP_RANGE.min}, ${CEILING_DBTP_RANGE.max}] dBTP.` };
  }
  let preset: MasterPreset = DEFAULT_EXPORT_OPTIONS.preset;
  if (params.preset !== undefined) {
    if (typeof params.preset !== 'string' || !(PRESETS as readonly string[]).includes(params.preset)) {
      return { ok: false, message: `preset must be one of: ${PRESETS.join(', ')}.` };
    }
    preset = params.preset as MasterPreset;
  } else if (targetLufs !== undefined || ceilingDbtp !== undefined) {
    preset = 'custom';
  }
  if (preset !== 'custom' && (targetLufs !== undefined || ceilingDbtp !== undefined)) {
    return { ok: false, message: `targetLufs / ceilingDbtp go with preset "custom" (the ${preset} preset is ${MASTER_PRESETS[preset].targetLufs} LUFS / ${MASTER_PRESETS[preset].ceilingDbtp} dBTP).` };
  }

  let masterBitDepth = DEFAULT_EXPORT_OPTIONS.masterBitDepth;
  if (params.bitDepth !== undefined) {
    if (params.bitDepth !== 16 && params.bitDepth !== 24 && params.bitDepth !== 32) return { ok: false, message: 'bitDepth must be 16, 24 or 32 (float).' };
    masterBitDepth = params.bitDepth;
  }
  let stemBitDepth = DEFAULT_EXPORT_OPTIONS.stemBitDepth;
  if (params.stemBitDepth !== undefined) {
    if (params.stemBitDepth !== 24 && params.stemBitDepth !== 32) return { ok: false, message: 'stemBitDepth must be 24 or 32 (float).' };
    stemBitDepth = params.stemBitDepth;
  }
  let sampleRate: ArrangementExportOptions['sampleRate'];
  if (params.sampleRate !== undefined && params.sampleRate !== null) {
    if (!(RATES as readonly unknown[]).includes(params.sampleRate)) return { ok: false, message: `sampleRate must be one of ${RATES.join(', ')} (omit it to keep the device rate).` };
    sampleRate = params.sampleRate as ArrangementExportOptions['sampleRate'];
  }
  if (sampleRate !== undefined && !outputs.has('master')) {
    return { ok: false, message: 'sampleRate is the MASTER delivery rate — add "master" to outputs (the Mix and stems stay at the device rate).' };
  }

  // S-243: the export's name. Explicit here; the handler resolves an absent one (the project's last
  // name, else "<Project> Bounce").
  let name: string | undefined;
  if (params.name !== undefined && params.name !== null) {
    if (typeof params.name !== 'string' || !params.name.trim()) {
      return { ok: false, message: 'name must be a non-empty text — the export folder and its files are named after it.' };
    }
    name = cutText(params.name.trim(), 120);
  }
  // S-243: the tail — "auto" (until silent, ≤ the cap) or a fixed length in seconds.
  // Absent = auto (the export's default); only an asked-for tail rides the options.
  let tail: ExportTail | undefined;
  if (params.tail !== undefined && params.tail !== null) {
    const raw = params.tail;
    const isAuto = typeof raw === 'string' && raw.trim().toLowerCase() === 'auto';
    const seconds = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' && !isAuto ? Number(raw) : Number.NaN;
    if (isAuto) {
      tail = { mode: 'auto' };
    } else if (Number.isFinite(seconds) && seconds >= FIXED_TAIL_RANGE.min && seconds <= FIXED_TAIL_RANGE.max) {
      tail = { mode: 'fixed', seconds };
    } else {
      return {
        ok: false,
        message: `tail must be "auto" (until silent, at most ${TAIL_CAP_SECONDS} s) or a fixed length in seconds [${FIXED_TAIL_RANGE.min}, ${FIXED_TAIL_RANGE.max}].`,
      };
    }
  }
  const rawPath = params.path ?? params.destination;
  if (rawPath !== undefined && (typeof rawPath !== 'string' || !rawPath.trim())) return { ok: false, message: 'path must be a folder path.' };
  const destination = path.resolve(expandHome(typeof rawPath === 'string' ? rawPath.trim() : defaultDestination));
  const inside = insideStudioRefusal(destination, 'An export');
  if (inside) return { ok: false, message: inside };

  return {
    ok: true,
    options: {
      destination,
      ...(name !== undefined ? { name } : {}),
      ...(tail !== undefined ? { tail } : {}),
      mix: outputs.has('mix'),
      master: outputs.has('master'),
      stems: outputs.has('stems'),
      editableStems: outputs.has('editableStems'),
      ableton: outputs.has('ableton'),
      preset,
      ...(preset === 'custom' ? { targetLufs: targetLufs ?? MASTER_PRESETS.streaming.targetLufs, ceilingDbtp: ceilingDbtp ?? MASTER_PRESETS.streaming.ceilingDbtp } : {}),
      masterBitDepth,
      stemBitDepth,
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      renderStale: params.renderStale !== false,
      ...(params.pathFree === true ? { pathFree: true } : {}),
      // S-311 (D-130 / D-131): the score is on and its notes off unless asked; export.json states both.
      ...(params.score === false ? { score: false } : {}),
      ...(params.score !== false && params.scoreNotes === true ? { scoreNotes: true } : {}),
    },
  };
}

export const arrangement_export: ToolDefinition = {
  name: 'arrangement_export',
  // S-591C: its job starts in the core handler (or, before, in the removed legacy body): declared, not walker-derived.
  asyncJob: true,
  scope: 'project',
  deferLoading: true,
  // S-133: writes audio files OUTSIDE the app (any folder) — no undo reaches them. An agent call
  // asks the user first, like export_audio; the Export dialog IS that confirmation (userConfirmed).
  irreversible: true,
  cli: {
    command: 'arrangement export',
    examples: [
      'sas run arrangement_export',
      'sas run arrangement_export -p preset=loud -p stems=true',
      'sas run arrangement_export -p outputs=\'["master"]\' -p preset=custom -p targetLufs=-16 -p ceilingDbtp=-1.5 -p bitDepth=16 -p sampleRate=44100',
      'sas run arrangement_export -p ableton=true -p editableStems=true -p path=~/Desktop',
      'sas run arrangement_export -p name="Night Drive Bounce" -p tail=1.0',
      'sas run arrangement_export -p outputs=\'["stempack"]\'',
      'sas run arrangement_export -p outputs=\'["sasplay"]\'',
    ],
  },
  description: `Export the bound project's LOCAL arrangement as finished audio: the Mix (32-bit float WAV at the device rate, no normalization / limiter / dither, the song plus its tail), a MASTER (loudness-targeted + true-peak limited by sas-audio-tool), panel STEMS (one per panel bus, faders / pans / bus FX baked; unbussed layers individually), EDITABLE pre-bus layer stems, an Ableton hand-off (full-length stems at 0 dB + locators at the sections), and a STEM PACKAGE (stempack, new engine only: a "<name> stempack" folder inside the export with manifest.json in the open stempack/0 format, one continuous 48 kHz 24-bit FLAC per panel stem with its role, the Mix as the fallback, the sections and tempo/meter map in frames, SHA-256 per file; resampled to 48 kHz when the project runs at another rate; plays back as the Mix at face value; its title is the arrangement's name, else the project's; stem labels are unique, a repeated one gets its scene, e.g. "Drums (Verse)"), and a PLAYABLE SONG (sasplay: one "<name>.sasplay" file for the song player, the mix at −14 LUFS / −1 dBTP with one scene per section and a join for every way from one scene to another, with the transitions chosen in list_transition_pairs; 3 to 15 scenes: with more sections short neighbours become one, and a song of one or two is cut at a bar). On the new engine the export first waits (at most 30 s, Cancel ends it) for the arrangement's stems to finish loading. Everything renders offline from the arrangement (never a live capture; the master monitor chain is excluded). Out-of-date layer stems render first (renderStale:false refuses with the list instead). Stems are null-tested against the Mix (Σ stems − Mix ≤ −60 dB). Writes a NEW folder "<name> <date time>" inside path — never overwrites: a second export in the same minute gets "(2)", "(3)" — with an export.json sidecar (name, tail, hashes, loudness report, engine, plugin versions, and the resolved score: tempo and meter maps, the bar grid, the sections and every layer as it plays — where it sounds, its fades, gains and placed effects; with scoreNotes, the notes it plays). The name defaults to this project's last export name, else "<Project> Bounce". Stops arrangement playback while it renders. An export of only a stem package, a playable song or the Ableton hand-off gets no export.json unless score or scoreNotes is true. When export.json cannot be written the audio stays, metadataPath is null, and notDone and warnings say so.

WHEN TO USE: "export the song", "master it for Spotify", "give me stems", "send the arrangement to Ableton".
INPUTS: outputs (list of mix|master|stems|editableStems|ableton|stempack|sasplay, or the names in one text with commas between them; default [mix, master]); stems / editableStems / ableton / stempack (booleans, add or remove those outputs); preset (streaming = −14 LUFS / −1 dBTP [default], loud = −9 / −1, custom); targetLufs [−60, −1] + ceilingDbtp [−20, 0] (custom; either one alone implies custom); bitDepth (master: 24 TPDF-dithered [default], 16 TPDF, 32 float); stemBitDepth (32 float [default] or 24); sampleRate (44100 | 48000 | 96000 — the MASTER's delivery rate, resampled from the 32f Mix before mastering with a Kaiser-windowed sinc — flat to 20.5 kHz at 44.1 kHz, conversion error about −150 dB; default = no resampling); path (destination folder; default ~/Music/Signals & Sorcery Exports); name (the export's name: folder + files; remembered per project); tail ("auto" = until silent, at most 10 s [default], or a fixed length in seconds [0, 30], e.g. "1.0"); renderStale (default true); pathFree (default false: true leaves every absolute path out of export.json); score (default true: export.json carries the resolved score); scoreNotes (default false: include the played notes per layer in the score).
OUTPUTS: async job → { changes: { folder, files[{kind (mix|master|stem|editable|stempack-manifest|stempack-stem|stempack-mix|sasplay),label,path,bitDepth,sampleRate,peakDbfs}] (a stem package lists its manifest, stems and fallback mix here; bitDepth/sampleRate null for the manifest), lengthSeconds, sampleRate, master: { preset, targetLufs, ceilingDbtp, input/output { lufsI, lra, truePeakDbtp, plrDb }, gainReduction { peakDb, meanDb }, dither, resampled, warnings }, nullTest { pass, residualPeakDbfs }, stempack { folder, manifestPath, frames, tailFrames, sourceSampleRate, resampled, nullTest, sections, stems[{id,label,role,channels,gainDb,file}] }, sasplay { path, bytes, scenes, frames, large, transitions }, monoContent, abletonBundle, metadataPath, warnings } }. Cancel with arrangement_export_cancel. Errors: STEMS_STALE (with the list), STEMPACK_FAILED, SASPLAY_FAILED, ARRANGEMENT_EMPTY, AUDIO_TOOL_MISSING (restart S&S), EXPORT_RUNNING, TRANSITION_RENDER_IN_PROGRESS.`,
  inputSchema: {
    type: 'object',
    properties: {
      outputs: { type: 'array', items: { type: 'string', enum: [...OUTPUTS] }, description: 'What to write (default ["mix","master"])' },
      stems: { type: 'boolean', description: 'Panel stems (one per panel bus + unbussed layers)' },
      editableStems: { type: 'boolean', description: 'Per-layer pre-bus stems of the bussed layers' },
      ableton: { type: 'boolean', description: 'The Ableton hand-off (implies the stems)' },
      stempack: { type: 'boolean', description: 'A stem package (stempack/0: manifest.json + 48 kHz FLAC stems + the Mix as fallback); new engine only' },
      preset: { type: 'string', enum: [...PRESETS], description: 'Master preset (default streaming)' },
      targetLufs: { type: 'number', description: 'Custom integrated loudness target, LUFS [-60, -1]' },
      ceilingDbtp: { type: 'number', description: 'Custom true-peak ceiling, dBTP [-20, 0]' },
      bitDepth: { type: 'number', enum: [16, 24, 32], description: 'Master bit depth (default 24, TPDF dither; 32 = float)' },
      stemBitDepth: { type: 'number', enum: [24, 32], description: 'Stem bit depth (default 32 float)' },
      sampleRate: { type: 'number', enum: [...RATES], description: 'Master delivery rate (default: the device rate)' },
      path: { type: 'string', description: 'Destination folder (a new sub-folder is created inside)' },
      name: { type: 'string', description: 'The export\'s name — its folder "<name> <date time>" and every file (default: this project\'s last export name, else "<Project> Bounce")' },
      tail: { type: 'string', description: '"auto" (until silent, at most 10 s; default) or a fixed length in seconds after the song end, e.g. "1.0"' },
      renderStale: { type: 'boolean', description: 'Render out-of-date layer stems first (default true)' },
      pathFree: { type: 'boolean', description: 'Leave every absolute path out of export.json (no destination or master file paths; notes bundle-relative, home as ~). Default false' },
      score: { type: 'boolean', description: 'Write the resolved score into export.json: tempo and meter maps, bar grid, sections, every layer as it plays. Default true' },
      scoreNotes: { type: 'boolean', description: 'Include the played notes per layer in the score. Default false' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: { jobId: { type: 'string' }, arrangementId: { type: 'string' }, destination: { type: 'string' }, name: { type: 'string' } },
    required: ['jobId'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_export';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_export_cancel: ToolDefinition = {
  name: 'arrangement_export_cancel',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'arrangement export-cancel',
    examples: ['sas run arrangement_export_cancel', 'sas run arrangement_export_cancel -p jobId=<id>'],
  },
  description: `Cancel the running arrangement export (arrangement_export). The engine render job is cancelled and mastering stops. The job ends failed with "CANCELLED": files that were already whole when the render stopped are kept and counted in its error; with none, or during mastering, the export folder is removed. No-op error when nothing is exporting.

INPUTS: jobId (optional — the export's job id; default the running export).
OUTPUTS: { changes: { cancelled: true, jobId, phase } } (phase, new engine only: what the export was doing — stems | loading | render | master | encode | package; the reply names it).`,
  inputSchema: {
    type: 'object',
    properties: { jobId: { type: 'string', description: 'The export job id (default: the running export)' } },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      cancelled: { type: 'boolean' },
      jobId: { type: 'string' },
      // S-877 F6: the new engine's export names the phase it was cancelled in
      phase: { type: 'string', description: 'New engine only: stems | loading | render | master | encode | package' },
    },
    required: ['cancelled'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_export_cancel';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: no legacy export can run any more (its pipeline is removed); the core's export cancel is the core handler.
    return legacyArrangementRefusal(action);
  },
};

export const arrangementExportTools: ToolDefinition[] = [arrangement_export, arrangement_export_cancel];
