import type { AbletonExportResult } from '../../shared/types/ableton-export.types';

/** What is said after a scene or the project was sent to Ableton Live: where it is there, and what was not sent. */
export function abletonSent(what: string, result: Pick<AbletonExportResult, 'warnings'>): { type: 'success' | 'warning'; title: string; message: string; duration: number } {
  const ready = `${what} ready. In Ableton: right-click a scene → Import S&S scene.`;
  const left = result.warnings ?? [];
  if (left.length === 0) return { type: 'success', title: 'Sent to Ableton', message: ready, duration: 5000 };
  return { type: 'warning', title: 'Sent to Ableton, but not everything', message: [ready, ...left].join(' '), duration: 0 };
}
