/**
 * The Export dialog's form + result reading (S-062) — pure, so the params the
 * dialog sends to `arrangement_export` and the way it reads the job's report
 * are unit-tested without a DOM.
 */
import type { ArrangementExportSummary } from '../../../shared/types/arrangement-editor.types';
import { MOST_SONG_BYTES, MOST_SONG_SECONDS } from '../../../shared/types/song-publish.types';

export type ExportPreset = 'streaming' | 'loud' | 'custom';

export interface ExportForm {
  mix: boolean;
  master: boolean;
  preset: ExportPreset;
  targetLufs: number;
  ceilingDbtp: number;
  bitDepth: 16 | 24 | 32;
  /** null = the device rate (no resampling). */
  sampleRate: 44100 | 48000 | 96000 | null;
  stems: boolean;
  editableStems: boolean;
  /** The song as one file for the player (.sasplay). */
  song: boolean;
  /** The arrangement for Ableton Live: the stems and the sections, for the extension there. */
  ableton: boolean;
  stemBitDepth: 24 | 32;
  renderStale: boolean;
  destination: string;
  /**
   * S-243: the export's name (its folder + files). Per PROJECT — prefilled from main (the project's
   * last export name, else "<Project> Bounce"); never kept in this viewer-wide saved form. Empty = main
   * decides.
   */
  name: string;
  /** S-243: "auto" = until silent (at most 10 s); "fixed" = exactly tailSeconds after the song. */
  tailMode: 'auto' | 'fixed';
  tailSeconds: number;
}

/** S-243: a fixed tail's range, seconds (the tool's FIXED_TAIL_RANGE). */
export const FIXED_TAIL_MIN = 0;
export const FIXED_TAIL_MAX = 30;

export const PRESET_VALUES: Record<Exclude<ExportPreset, 'custom'>, { targetLufs: number; ceilingDbtp: number; label: string }> = {
  streaming: { targetLufs: -14, ceilingDbtp: -1, label: 'Streaming (−14 LUFS, −1 dBTP)' },
  loud: { targetLufs: -9, ceilingDbtp: -1, label: 'Loud (−9 LUFS, −1 dBTP)' },
};

export const DEFAULT_FORM: ExportForm = {
  mix: true,
  master: true,
  preset: 'streaming',
  targetLufs: -14,
  ceilingDbtp: -1,
  bitDepth: 24,
  sampleRate: null,
  stems: false,
  editableStems: false,
  song: false,
  ableton: false,
  stemBitDepth: 32,
  renderStale: true,
  destination: '',
  name: '',
  tailMode: 'auto',
  tailSeconds: 1,
};

/** The form where the browser chooses the place. Editable stems and the hand-off to Ableton Live are Desktop-only; playable Minstrel .sasplay songs export on Web too. */
export function forDownload(form: ExportForm): ExportForm {
  return { ...form, editableStems: false, ableton: false, destination: 'downloads' };
}

/** Why the form can't be exported yet, or null. */
export function formProblem(form: ExportForm): string | null {
  if (!(form.mix || form.master || form.stems || form.editableStems || form.song || form.ableton)) return 'Choose at least one thing to export.';
  if (!form.destination.trim()) return 'Choose a destination folder.';
  if (form.tailMode === 'fixed' && (!Number.isFinite(form.tailSeconds) || form.tailSeconds < FIXED_TAIL_MIN || form.tailSeconds > FIXED_TAIL_MAX)) {
    return `A fixed tail must be between ${FIXED_TAIL_MIN} and ${FIXED_TAIL_MAX} seconds.`;
  }
  if (form.master && form.preset === 'custom') {
    if (!Number.isFinite(form.targetLufs) || form.targetLufs < -60 || form.targetLufs > -1) return 'Target loudness must be between −60 and −1 LUFS.';
    if (!Number.isFinite(form.ceilingDbtp) || form.ceilingDbtp < -20 || form.ceilingDbtp > 0) return 'True-peak ceiling must be between −20 and 0 dBTP.';
  }
  return null;
}

/** The form → `arrangement_export` params. */
export function formToParams(form: ExportForm, arrangementId: string | null): Record<string, unknown> {
  const outputs: string[] = [];
  if (form.mix) outputs.push('mix');
  if (form.master) outputs.push('master');
  if (form.stems) outputs.push('stems');
  if (form.editableStems) outputs.push('editableStems');
  if (form.song) outputs.push('sasplay');
  if (form.ableton) outputs.push('ableton');
  return {
    outputs,
    ...(arrangementId ? { arrangementId } : {}),
    path: form.destination.trim(),
    // S-243: an empty name lets main decide (the project's last export name, else "<Project> Bounce");
    // the tool's default tail is auto.
    ...(form.name.trim() ? { name: form.name.trim() } : {}),
    ...(form.tailMode === 'fixed' ? { tail: form.tailSeconds } : {}),
    renderStale: form.renderStale,
    ...(form.stems || form.editableStems ? { stemBitDepth: form.stemBitDepth } : {}),
    ...(form.master
      ? {
          preset: form.preset,
          bitDepth: form.bitDepth,
          ...(form.preset === 'custom' ? { targetLufs: form.targetLufs, ceilingDbtp: form.ceilingDbtp } : {}),
          ...(form.sampleRate ? { sampleRate: form.sampleRate } : {}),
        }
      : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isExportSummary(v: unknown): v is ArrangementExportSummary {
  return (
    isRecord(v) &&
    typeof v.folder === 'string' &&
    Array.isArray(v.files) &&
    v.files.every((f: unknown) => isRecord(f) && typeof f.path === 'string' && typeof f.label === 'string') &&
    // Null when the export has no export.json; its report is still read.
    (typeof v.metadataPath === 'string' || v.metadataPath === null) &&
    Array.isArray(v.warnings) &&
    (v.master === null || isRecord(v.master)) &&
    (v.nullTest === null || isRecord(v.nullTest))
  );
}

/** A completed job's `result` → the export summary (null when it isn't one). */
export function readExportSummary(result: unknown): ArrangementExportSummary | null {
  const changes = isRecord(result) ? result.changes : null;
  return isExportSummary(changes) ? changes : null;
}

/** "−14.0 LUFS" style; "—" when not measurable. */
export function fmt(value: number | null | undefined, unit: string, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const text = value.toFixed(digits).replace('-', '−');
  return unit ? `${text} ${unit}` : text;
}

/** Plain-language copy for the warning codes the export / master report. */
export function warningText(raw: string | { code: string; message: string }): { code: string; text: string } {
  // A sentence without a code has none: its first words are no label.
  const code = typeof raw === 'string' ? /^[A-Z][A-Z0-9_]+(?=:)/.exec(raw)?.[0] ?? '' : raw.code;
  const message = typeof raw === 'string' ? raw.slice(code ? code.length + 1 : 0).trim() : raw.message;
  switch (code) {
    case 'HEAVY_LIMITING':
      return { code, text: `Heavy limiting — the limiter works hard to reach the target (${message}). Consider a lower target or a quieter mix.` };
    case 'TARGET_MISSED':
      return { code, text: `Target missed — ${message}` };
    case 'NULL_TEST_FAILED':
      return { code, text: `The stems don't sum back to the Mix — ${message}` };
    case 'MONO_CONTENT':
      return { code, text: 'Mono content — delivered as stereo (both channels identical).' };
    default:
      return { code, text: message || code };
  }
}

/** The master + export warnings, de-duplicated by code + text. */
export function summaryWarnings(summary: ArrangementExportSummary): Array<{ code: string; text: string }> {
  const seen = new Set<string>();
  const out: Array<{ code: string; text: string }> = [];
  for (const w of summary.warnings.map((x) => warningText(x))) {
    const key = `${w.code}|${w.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(w);
    }
  }
  return out;
}

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The exported song for the player: its name, what is in it, and what to do with it. Null when none was made. */
export function songFileWords(summary: ArrangementExportSummary): { name: string; holds: string; next: string; tooMuch: boolean } | null {
  const song = summary.sasplay;
  if (!song) return null;
  const name = song.path.split(/[\\/]/).pop() ?? song.path;
  const size = song.bytes / 1024 ** 2;
  const holds = [`${size < 0.1 ? '0.1' : size.toFixed(1)} MB`, counted(song.scenes, 'scene'), song.transitions ? counted(song.transitions, 'transition') : 'no transitions'].join(' · ');
  const [mostMb, mostMinutes] = [MOST_SONG_BYTES / 1024 ** 2, MOST_SONG_SECONDS / 60];
  if (song.bytes > MOST_SONG_BYTES || song.frames / 48_000 > MOST_SONG_SECONDS) {
    return { name, holds, tooMuch: true, next: `Minstrel takes at most ${mostMb} MB and ${mostMinutes} minutes, so this song cannot be published. Use fewer or shorter sections.` };
  }
  // On Web several files come as one ZIP.
  const unpack = !summary.folder && summary.files.length > 1 ? 'Take it out of the ZIP, then open it' : 'Open it';
  return { name, holds, tooMuch: false, next: `This file is on this device only. ${unpack} in Minstrel with “Play .sasplay File” to hear it. For a link to share, use Publish in the Arranger.` };
}

const FORM_STORAGE_KEY = 'sas.arrangement-export.form.v1';

/** Only the fields of `raw` that are valid form values. */
export function validFormFields(raw: unknown): Partial<ExportForm> {
  if (!isRecord(raw)) return {};
  const out: Partial<ExportForm> = {};
  for (const key of ['mix', 'master', 'stems', 'editableStems', 'song', 'ableton', 'renderStale'] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key] as boolean;
  }
  if (raw.preset === 'streaming' || raw.preset === 'loud' || raw.preset === 'custom') out.preset = raw.preset;
  if (typeof raw.targetLufs === 'number' && Number.isFinite(raw.targetLufs)) out.targetLufs = raw.targetLufs;
  if (typeof raw.ceilingDbtp === 'number' && Number.isFinite(raw.ceilingDbtp)) out.ceilingDbtp = raw.ceilingDbtp;
  if (raw.bitDepth === 16 || raw.bitDepth === 24 || raw.bitDepth === 32) out.bitDepth = raw.bitDepth;
  if (raw.stemBitDepth === 24 || raw.stemBitDepth === 32) out.stemBitDepth = raw.stemBitDepth;
  if (raw.sampleRate === null || raw.sampleRate === 44100 || raw.sampleRate === 48000 || raw.sampleRate === 96000) out.sampleRate = raw.sampleRate;
  if (typeof raw.destination === 'string') out.destination = raw.destination;
  // S-243: the tail is a viewer preference; the NAME is per project and is never restored from here.
  if (raw.tailMode === 'auto' || raw.tailMode === 'fixed') out.tailMode = raw.tailMode;
  if (typeof raw.tailSeconds === 'number' && Number.isFinite(raw.tailSeconds) && raw.tailSeconds >= FIXED_TAIL_MIN && raw.tailSeconds <= FIXED_TAIL_MAX) {
    out.tailSeconds = raw.tailSeconds;
  }
  return out;
}

/** The last-used form (a per-viewer convenience; never required). */
export function loadSavedForm(): Partial<ExportForm> {
  try {
    const raw = window.localStorage.getItem(FORM_STORAGE_KEY);
    return validFormFields(raw ? JSON.parse(raw) : null);
  } catch {
    return {};
  }
}

export function saveForm(form: ExportForm): void {
  try {
    // S-243: the name belongs to the project (main remembers it), not to this viewer-wide form.
    const { name: _name, ...rest } = form;
    void _name;
    window.localStorage.setItem(FORM_STORAGE_KEY, JSON.stringify(rest));
  } catch {
    // storage unavailable — the defaults apply next time
  }
}
