/**
 * What a desktop arrangement's player is actually playing — said plainly,
 * because the two mixes differ by design (plan §2 "Two mixes of one
 * arrangement"): the desktop's own master is the REAL mix (bus FX, pan,
 * faders); the server preview is an approximation (stem gains + pan, no bus
 * FX). Pure, so the words are tested.
 */
import type { DraftDetail, HeadArrangement } from '@signalsandsorcery/arranger-contract';

export interface PlaybackBadge {
  kind: 'master' | 'preview' | 'none';
  label: string;
  detail: string | null;
}

const fmt = (value: number | undefined, unit: string): string | null =>
  typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} ${unit}` : null;

export function playbackBadge(draft: Pick<DraftDetail, 'playback' | 'preview_status' | 'master_report' | 'audio_url'>): PlaybackBadge {
  if (draft.playback === 'desktop_master' && draft.audio_url) {
    const report = draft.master_report ?? {};
    const detail = [fmt(report.lufs_i, 'LUFS'), fmt(report.true_peak, 'dBTP')].filter(Boolean).join(' · ');
    return { kind: 'master', label: 'Desktop mix', detail: detail || null };
  }
  if (draft.playback === 'server_preview' && draft.audio_url) {
    return { kind: 'preview', label: 'Preview (no bus FX)', detail: 'A server render of the stems — the desktop mix replaces it once uploaded.' };
  }
  switch (draft.preview_status) {
    case 'queued':
    case 'rendering':
      return { kind: 'none', label: 'Preview rendering…', detail: null };
    case 'pending':
      return { kind: 'none', label: 'No audio yet', detail: 'A preview renders after two quiet minutes; the desktop mix appears when the app uploads it.' };
    case 'failed':
      return { kind: 'none', label: 'Preview failed', detail: 'The desktop mix appears when the app uploads it.' };
    case 'skipped':
      return { kind: 'none', label: 'No preview for this checkpoint', detail: 'A newer checkpoint superseded it.' };
    default:
      return { kind: 'none', label: 'No audio yet', detail: null };
  }
}

/** One line for a desktop lineage in the project page's list. */
export function lineageStatus(a: Pick<HeadArrangement, 'master_source' | 'preview_status' | 'head_created_at' | 'proposals'>): string {
  const parts: string[] = [];
  if (a.master_source === 'desktop') parts.push('desktop mix');
  else if (a.preview_status === 'ready') parts.push('preview (no bus FX)');
  else if (a.preview_status === 'queued' || a.preview_status === 'rendering') parts.push('preview rendering');
  else parts.push('no audio yet');
  if (a.head_created_at) parts.push(`synced ${new Date(a.head_created_at).toLocaleDateString()}`);
  const proposals = (a.proposals ?? []).length;
  if (proposals > 0) parts.push(`${proposals} proposal${proposals === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
