/**
 * Block-time math — an EXACT mirror of the render worker's compiler
 * (sas-gateway app/worker/compiler.py): quarter-note units, js_round frame
 * boundaries. Mirroring at frame precision means the UI's block strip lines
 * up sample-exactly with the rendered audio.
 */
import type { ArrangementContract, ContractBlock } from './types';

export function jsRound(x: number): number {
  return Math.floor(x + 0.5);
}

export function qnPerBar(timeSignature: string): number {
  const parts = timeSignature.split('/');
  if (parts.length !== 2) return 4;
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return 4;
  }
  return (num * 4) / den;
}

export function blockFrames(
  block: ContractBlock,
  bpm: number,
  sampleRate: number
): number {
  const framesPerQn = (sampleRate * 60) / bpm;
  return jsRound(block.length_bars * qnPerBar(block.time_signature) * framesPerQn);
}

export interface BlockSpan {
  blockId: string;
  kind: ContractBlock['kind'];
  /** Human label: form role when the brain assigned one, else scene/blend ids. */
  label: string;
  formRole: string | null;
  startSec: number;
  endSec: number;
  lengthBars: number;
}

/** Timeline spans for every block, frame-accurate against the render. */
export function computeBlockSpans(contract: ArrangementContract): BlockSpan[] {
  const spans: BlockSpan[] = [];
  let frame = 0;
  for (const block of contract.blocks) {
    const frames = blockFrames(block, contract.project_bpm, contract.sample_rate);
    const fallback =
      block.kind === 'section' ? block.scene_id : `${block.from_scene} → ${block.to_scene}`;
    const themed = block.form_role ? block.form_role.toUpperCase() : fallback;
    // Handle-first labels (brain-0.7.0+): "A2 · DROP" / "A1→B1".
    const label =
      block.kind === 'section'
        ? block.section_handle
          ? `${block.section_handle} · ${themed}`
          : themed
        : (block.seam_label ?? themed);
    spans.push({
      blockId: block.block_id,
      kind: block.kind,
      label,
      formRole: block.form_role ?? null,
      startSec: frame / contract.sample_rate,
      endSec: (frame + frames) / contract.sample_rate,
      lengthBars: block.length_bars,
    });
    frame += frames;
  }
  return spans;
}

export function totalDurationSeconds(contract: ArrangementContract): number {
  const spans = computeBlockSpans(contract);
  return spans.length === 0 ? 0 : spans[spans.length - 1].endSec;
}

export function blockAt(spans: BlockSpan[], sec: number): BlockSpan | null {
  for (const span of spans) {
    if (sec >= span.startSec && sec < span.endSec) return span;
  }
  return spans.length > 0 && sec >= spans[spans.length - 1].endSec
    ? spans[spans.length - 1]
    : null;
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
