/**
 * #579 (Steve, D-872: "if the user does not met the system requirements we inform them why something isn't working"):
 * one wording for "the disk is too full" across the write paths (scene render, freeze, bounce and layer stems through
 * the engine's `RENDER_DISK_SPACE`; the arrangement export's `WRITE_FAILED` on a full disk; the stem splitter). It
 * names the requirement (free disk space, with the numbers when known) and the remedy, and links the System
 * requirements page. The stable codes stay the callers' (`RENDER_DISK_SPACE`, `WRITE_FAILED` + `reason`, `DISK_SPACE`).
 *
 * Pure (no I/O): shared by the bridge (src/audio-engine) and the main process.
 */
import { SYSTEM_REQUIREMENTS_URL } from './constants/system-requirements';

/** The app's own code for a write refused (or stopped) for lack of free space (as the convert run's preflight). */
export const DISK_SPACE_CODE = 'DISK_SPACE';
/**
 * The engine core's code for a full disk (render.rs `DISK_SPACE_CODE`): a render refused before writing (scene render,
 * and since core S-579 `arrangement.renderStart`), and since S-579 also a scene or arrangement render whose write hit
 * a full disk. Since S-579 it comes with `details {why: "noSpace", neededBytes?, freeBytes?}` (`CoreDiskSpaceDetails`).
 */
export const RENDER_DISK_SPACE_CODE = 'RENDER_DISK_SPACE';
/** The core's `details.why` for a full disk (render.rs `NO_SPACE_WHY`; import and recording use the same word). */
export const NO_SPACE_WHY = 'noSpace';

/** The core's `details` beside `RENDER_DISK_SPACE` (S-579): the sizes only when its pre-check measured them. */
export interface CoreDiskSpaceDetails {
  why?: string;
  neededBytes?: number;
  freeBytes?: number;
}

const GB = 1e9;

/** Bytes as a short decimal size, as Finder shows it ("1.2 GB", "350 MB"). */
export function formatDiskBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/**
 * The user's sentence for a write that needs more free space. `what` completes "to ..." ("render this scene").
 * `need` / `free` in bytes when known.
 */
export function diskSpaceMessage(what: string, need?: number | null, free?: number | null): string {
  const known = typeof need === 'number' && Number.isFinite(need) && need > 0;
  const numbers = known
    ? ` It needs about ${formatDiskBytes(need)}${typeof free === 'number' && Number.isFinite(free) && free >= 0 ? `, and only ${formatDiskBytes(free)} is free` : ''}.`
    : '';
  return (
    `Not enough free disk space to ${what}.${numbers} ` +
    `Free up space on the disk (empty the Trash, or delete old renders, exports and downloads you no longer need), then try again. ` +
    `System requirements: ${SYSTEM_REQUIREMENTS_URL}`
  );
}

/**
 * An OS "disk full" error in text (ENOSPC; Rust's io::Error says "No space left on device (os error 28)", on Windows
 * the system's own words in the user's language, then "(os error 112)"). For the
 * stem splitter (an external tool with no typed code). For the engine core it is a FALLBACK ONLY, for a core older
 * than S-579 (which answered a full disk without a code): read `coreDiskSpace` first.
 */
export function isDiskFullText(text: unknown): boolean {
  return typeof text === 'string' && /\bENOSPC\b|no space left on device|not enough space on the disk|os error (28|112)\b/i.test(text);
}

/** The engine's `RENDER_DISK_SPACE` text ("Not enough disk space to render: <need> bytes needed, <free> free") as numbers. */
export function parseRenderDiskSpace(text: unknown): { need: number; free: number } | null {
  if (typeof text !== 'string') return null;
  const m = /(\d+) bytes needed, (\d+) free/.exec(text);
  return m ? { need: Number(m[1]), free: Number(m[2]) } : null;
}

const size = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * The engine core's typed full disk (S-579), or null: the code `RENDER_DISK_SPACE` is the contract, with the sizes
 * from `details` when the core measured them. A core before S-579 sent the code without `details` on
 * its pre-check only: the sizes then come from its words (`parseRenderDiskSpace`).
 */
export function coreDiskSpace(code: unknown, details: unknown, text?: unknown): { need?: number; free?: number } | null {
  const d = details !== null && typeof details === 'object' ? (details as CoreDiskSpaceDetails) : undefined;
  if (code !== RENDER_DISK_SPACE_CODE) return null;
  const need = size(d?.neededBytes);
  if (need !== undefined) return { need, free: size(d?.freeBytes) };
  const parsed = parseRenderDiskSpace(text);
  return parsed ?? {};
}
