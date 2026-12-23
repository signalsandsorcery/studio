/**
 * What an arrangement export renders and where it writes (S-062, plan §8) —
 * pure: plan + mix + catalog + options → folder, files, engine render jobs.
 *
 *   Mix           the whole Arrangement Edit, 32-bit float, device rate
 *   Master        `sas-audio-tool master` on the Mix (a preset / custom target)
 *   Stems         one per PANEL — every scene's bus of that panel summed through
 *                 its own chain, members' faders + pans baked — plus each
 *                 unbussed layer on its own (also baked). Σ stems = the Mix.
 *   Editable      per-layer, PRE-bus (fader + pan baked, no bus FX), for the
 *                 bussed layers (an unbussed layer's stem already is one)
 *
 * Engine render jobs (renderStart) take one bit depth for all their outputs,
 * so 24-bit stems ride a second job; the Mix is always 32f (J1).
 */
import * as path from 'path';
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';

import type { ArrangementRenderOutput, EngineTimelinePlan } from '../../../audio-engine/arrangement-types';
import { layerTrackKey } from './arrangement-planner-keys';

export type MasterPreset = 'streaming' | 'loud' | 'custom';

export const MASTER_PRESETS: Record<Exclude<MasterPreset, 'custom'>, { targetLufs: number; ceilingDbtp: number; label: string }> = {
  streaming: { targetLufs: -14, ceilingDbtp: -1, label: 'Streaming' },
  loud: { targetLufs: -9, ceilingDbtp: -1, label: 'Loud' },
};

/**
 * S-243: how far past the song end the files run. `auto` renders up to TAIL_CAP_SECONDS and trims
 * where the Mix falls below TAIL_FLOOR_DBFS (never before the song end); `fixed` ends every file
 * exactly `seconds` after the song end.
 */
export type ExportTail = { mode: 'auto' } | { mode: 'fixed'; seconds: number };
export const DEFAULT_EXPORT_TAIL: ExportTail = { mode: 'auto' };
/** S-243: a fixed tail's accepted range, seconds. */
export const FIXED_TAIL_RANGE = { min: 0, max: 30 } as const;

export interface ArrangementExportOptions {
  /** Absolute destination folder; the export writes a new sub-folder inside it. */
  destination: string;
  /**
   * S-243 (D-101/D-102): the export's name — the base of its folder and every file, sanitised with
   * safeName. The tool resolves it (an explicit name, else the project's last one, else
   * "<Project> Bounce"); absent, the arrangement's name (the pre-S-243 behaviour).
   */
  name?: string;
  /** S-243: the tail (default auto). */
  tail?: ExportTail;
  mix: boolean;
  master: boolean;
  stems: boolean;
  editableStems: boolean;
  ableton: boolean;
  preset: MasterPreset;
  /** Custom preset (and overrides): integrated loudness target, LUFS. */
  targetLufs?: number;
  /** Custom preset (and overrides): true-peak ceiling, dBTP. */
  ceilingDbtp?: number;
  /** The master file: 24 (TPDF-dithered, default), 16 (TPDF) or 32 (float, no dither). */
  masterBitDepth: 16 | 24 | 32;
  /** Stems: 32 (float, default) or 24. */
  stemBitDepth: 24 | 32;
  /** Delivery rate for the master; default = the device rate (no resampling). */
  sampleRate?: 44100 | 48000 | 96000;
  /** Render stale / missing stems first (default); false refuses with the list. */
  renderStale: boolean;
  /**
   * S-310 (export 1.1): leave every absolute path out of export.json — no options.destination, no
   * master.input / output path, the Ableton bundle by its folder name, warnings and null-test notes
   * bundle-relative with the home as "~". Default false.
   */
  pathFree?: boolean;
  /**
   * S-311 (export phase C, D-130): write the resolved score block (`score` + `scoreHash`: the timing
   * maps, the bar grid, the sections, every layer as it plays). Default true.
   */
  score?: boolean;
  /** S-311 (D-131 "Notes, off by default"): include the played notes per layer in the score. Default false. */
  scoreNotes?: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: Omit<ArrangementExportOptions, 'destination'> = {
  mix: true,
  master: true,
  stems: false,
  editableStems: false,
  ableton: false,
  preset: 'streaming',
  masterBitDepth: 24,
  stemBitDepth: 32,
  renderStale: true,
};

/** Bus reverb / delay ring-out rendered past the song end, then trimmed at the floor. */
export const TAIL_CAP_SECONDS = 10;
export const TAIL_FLOOR_DBFS = -90;

/** S-243: the seconds the engine renders past the song end for this tail. */
export function renderTailSeconds(tail: ExportTail | undefined): number {
  return tail?.mode === 'fixed' ? tail.seconds : TAIL_CAP_SECONDS;
}
/** Σ stems − Mix must stay at or below this (plan §8). */
export const NULL_TEST_THRESHOLD_DB = -60;

export type ExportFileKind = 'mix' | 'master' | 'stem' | 'editable';

export interface PlannedFile {
  kind: ExportFileKind;
  path: string;
  /** Human label ("Drums", "Kick (Verse)"). */
  label: string;
  /** What the stem holds (for the sidecar / Ableton hand-off). */
  busKeys?: string[];
  trackKeys?: string[];
  /** A stem that sums into the Mix (null test member). */
  sumsToMix: boolean;
}

export interface RenderJobPlan {
  bitDepth: 16 | 24 | 32;
  outputs: ArrangementRenderOutput[];
  files: PlannedFile[];
}

export interface ExportPlan {
  folder: string;
  baseName: string;
  files: PlannedFile[];
  jobs: RenderJobPlan[];
  master: { path: string; targetLufs: number; ceilingDbtp: number; bitDepth: 16 | 24 | 32; presetLabel: string } | null;
  /** The Mix file (always rendered: the master and the null test need it). */
  mixPath: string;
  keepMix: boolean;
  metadataPath: string;
}

export interface ExportLabels {
  arrangementName: string;
  /** trackKey → display ("Kick (Verse)"). */
  trackLabel(trackKey: string): string;
  /** pluginId → panel display ("Drums"). */
  panelLabel(pluginId: string): string;
}

/** A file-system-safe name component. */
export function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || 'Arrangement').slice(0, 80);
}

/** "2026-09-29 1432" (local time) — a folder suffix that sorts. */
export function stamp(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}${p(date.getMinutes())}`;
}

/** `@signalsandsorcery/drum-generator` → "Drum Generator" (the fallback panel label). */
export function panelLabelFromId(pluginId: string): string {
  const base = pluginId.split('/').pop() ?? pluginId;
  return base
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** The S&S panels' display names (stems are named after their panel). */
const KNOWN_PANELS: Record<string, string> = {
  '@signalsandsorcery/drum-generator': 'Drums',
  '@signalsandsorcery/bass-generator': 'Bass',
  '@signalsandsorcery/pad-generator': 'Pads',
  '@signalsandsorcery/synth-generator': 'Synths',
  '@signalsandsorcery/arp-generator': 'Arps',
  '@signalsandsorcery/ensemble-generator': 'Ensemble',
  '@signalsandsorcery/instrument-generator': 'Instruments',
  '@signalsandsorcery/loops': 'Loops',
  '@signalsandsorcery/stems': 'Stems',
  '@signalsandsorcery/mix-assets': 'Mix Assets',
  '@signalsandsorcery/recorder': 'Recordings',
  '@signalsandsorcery/text2voice-generator': 'Voice',
  '@signalsandsorcery/synthv-generator': 'Vocals',
  '@signalsandsorcery/freesound': 'Freesound',
};

/** A panel's name as the musician knows it. */
export const panelLabel = (pluginId: string): string => KNOWN_PANELS[pluginId] ?? panelLabelFromId(pluginId);

/** Labels from the scene catalog: "Kick (Verse)" per layer, the panel name per bus stem. */
export function catalogLabels(catalog: SceneCatalog, arrangementName: string): ExportLabels {
  const sceneName = new Map(catalog.scenes.map((s) => [String(s.id), s.name]));
  const trackName = new Map(catalog.tracks.map((t) => [String(t.id), { name: t.name ?? String(t.id), scene: String(t.homeSceneId) }]));
  return {
    arrangementName,
    trackLabel: (trackKey: string): string => {
      const layerKey = layerTrackKey(trackKey);
      const trackId = layerKey.slice(layerKey.indexOf('|') + 1);
      const t = trackName.get(trackId);
      return t ? `${t.name} (${sceneName.get(t.scene) ?? t.scene})` : trackId;
    },
    panelLabel,
  };
}

export function resolveMaster(opts: ArrangementExportOptions): { targetLufs: number; ceilingDbtp: number; presetLabel: string } {
  if (opts.preset === 'custom') {
    return {
      targetLufs: opts.targetLufs ?? MASTER_PRESETS.streaming.targetLufs,
      ceilingDbtp: opts.ceilingDbtp ?? MASTER_PRESETS.streaming.ceilingDbtp,
      presetLabel: 'Custom',
    };
  }
  const preset = MASTER_PRESETS[opts.preset];
  return {
    targetLufs: opts.targetLufs ?? preset.targetLufs,
    ceilingDbtp: opts.ceilingDbtp ?? preset.ceilingDbtp,
    presetLabel: preset.label,
  };
}

function numbered(n: number, total: number, label: string): string {
  const width = String(total).length < 2 ? 2 : String(total).length;
  return `${String(n).padStart(width, '0')} ${safeName(label)}.wav`;
}

/** `variant` ≥ 2 names a second export in the same minute: "… 1432 (2)". */
export function planExport(plan: EngineTimelinePlan, opts: ArrangementExportOptions, labels: ExportLabels, now: Date, variant = 1): ExportPlan {
  const baseName = safeName(opts.name ?? labels.arrangementName);
  const folder = path.join(opts.destination, `${baseName} ${stamp(now)}${variant > 1 ? ` (${variant})` : ''}`);
  const mixPath = path.join(folder, `${baseName} - Mix (32f).wav`);
  const files: PlannedFile[] = [];
  const mixFile: PlannedFile = { kind: 'mix', path: mixPath, label: 'Mix', sumsToMix: false };
  files.push(mixFile);

  // Stems: panels (bus groups) first, then unbussed layers, in plan order.
  const stemFiles: PlannedFile[] = [];
  const editableFiles: PlannedFile[] = [];
  const wantStems = opts.stems || opts.ableton;
  if (wantStems || opts.editableStems) {
    const busesByPanel = new Map<string, string[]>();
    for (const bus of plan.buses) {
      const pluginId = bus.busKey.slice(bus.busKey.indexOf('|') + 1);
      const list = busesByPanel.get(pluginId) ?? [];
      list.push(bus.busKey);
      busesByPanel.set(pluginId, list);
    }
    // A layer and its treatment companion (S-063b) are ONE stem: group by layer, in plan order.
    const byLayer = (tracks: EngineTimelinePlan['tracks']): Array<{ trackKey: string; trackKeys: string[] }> => {
      const groups = new Map<string, string[]>();
      for (const t of tracks) {
        const key = layerTrackKey(t.trackKey);
        groups.set(key, [...(groups.get(key) ?? []), t.trackKey]);
      }
      return [...groups].map(([trackKey, trackKeys]) => ({ trackKey, trackKeys }));
    };
    // S-167: an export is what you hear — a layer the arranger's own M / S silence (S-210, D-090: the
    // only cause, baked into plan.muted) gets no stem of its own, and a panel whose members are all silent none.
    const audible = plan.tracks.filter((t) => !t.muted);
    const unbussed = byLayer(audible.filter((t) => !t.busKey));
    const bussed = byLayer(audible.filter((t) => !!t.busKey));
    for (const [pluginId, busKeys] of [...busesByPanel]) {
      const keys = new Set(busKeys);
      const members = plan.tracks.filter((t) => t.busKey && keys.has(t.busKey));
      if (members.length > 0 && members.every((t) => t.muted)) busesByPanel.delete(pluginId);
    }
    const stemTotal = busesByPanel.size + unbussed.length;
    let n = 0;
    if (wantStems) {
      for (const [pluginId, busKeys] of busesByPanel) {
        n += 1;
        const label = labels.panelLabel(pluginId);
        stemFiles.push({ kind: 'stem', path: path.join(folder, 'Stems', numbered(n, stemTotal, label)), label, busKeys, sumsToMix: true });
      }
      for (const track of unbussed) {
        n += 1;
        const label = labels.trackLabel(track.trackKey);
        stemFiles.push({ kind: 'stem', path: path.join(folder, 'Stems', numbered(n, stemTotal, label)), label, trackKeys: track.trackKeys, sumsToMix: true });
      }
    }
    if (opts.editableStems) {
      bussed.forEach((track, i) => {
        const label = labels.trackLabel(track.trackKey);
        editableFiles.push({
          kind: 'editable',
          path: path.join(folder, 'Editable stems', numbered(i + 1, bussed.length, label)),
          label,
          trackKeys: track.trackKeys,
          sumsToMix: false,
        });
      });
    }
  }
  files.push(...stemFiles, ...editableFiles);

  const outputOf = (f: PlannedFile): ArrangementRenderOutput => ({
    path: f.path,
    ...(f.busKeys ? { busKeys: f.busKeys } : {}),
    ...(f.trackKeys ? { trackKeys: f.trackKeys } : {}),
    ...(f.kind === 'editable' ? { preBus: true } : {}),
  });

  const stemLike = [...stemFiles, ...editableFiles];
  const jobs: RenderJobPlan[] = [];
  const job32: PlannedFile[] = [mixFile, ...(opts.stemBitDepth === 32 ? stemLike : [])];
  jobs.push({ bitDepth: 32, outputs: job32.map(outputOf), files: job32 });
  if (opts.stemBitDepth === 24 && stemLike.length > 0) {
    jobs.push({ bitDepth: 24, outputs: stemLike.map(outputOf), files: stemLike });
  }

  let master: ExportPlan['master'] = null;
  if (opts.master) {
    const m = resolveMaster(opts);
    const bits = opts.masterBitDepth === 32 ? '32f' : `${opts.masterBitDepth}-bit`;
    const rate = opts.sampleRate ? `, ${opts.sampleRate / 1000} kHz` : '';
    const masterPath = path.join(folder, `${baseName} - Master (${m.presetLabel} ${m.targetLufs} LUFS, ${bits}${rate}).wav`);
    master = { path: masterPath, targetLufs: m.targetLufs, ceilingDbtp: m.ceilingDbtp, bitDepth: opts.masterBitDepth, presetLabel: m.presetLabel };
    files.push({ kind: 'master', path: masterPath, label: 'Master', sumsToMix: false });
  }

  return {
    folder,
    baseName,
    files,
    jobs,
    master,
    mixPath,
    keepMix: opts.mix,
    metadataPath: path.join(folder, `${baseName} - export.json`),
  };
}
