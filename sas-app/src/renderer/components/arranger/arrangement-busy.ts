/**
 * The arrangement pane's busy indicator (S-115, D-053): a calm "Preparing
 * 3/12…" while the arranger renders stems / exact edges / treatments, and
 * "Building 2/5…" while the engine loads the arrangement's bus FX — instead
 * of refusals that read as errors. Pure: folded from the pipeline's
 * `arrangement:prep-progress` events and the view's build progress.
 */
import type { ArrangementPrepProgressEvent } from '../../../shared/types/arrangement-editor.types';

export interface PrepProgress {
  phase: 'stems' | 'edges' | 'treatments';
  done: number;
  total: number;
}

/** One prep event folded into the running progress (null = nothing preparing). */
export function foldPrepEvent(prev: PrepProgress | null, event: ArrangementPrepProgressEvent): PrepProgress | null {
  switch (event.type) {
    case 'plan':
      return event.toRender > 0 ? { phase: 'stems', done: 0, total: event.toRender } : prev;
    case 'track-start':
      return { phase: 'stems', done: event.index - 1, total: event.total };
    case 'track-done':
    case 'track-failed':
      return { phase: 'stems', done: event.index, total: event.total };
    case 'edge-progress':
      return { phase: 'edges', done: event.done, total: event.total };
    case 'treatment-progress':
      return { phase: 'treatments', done: event.done, total: event.total };
    case 'done':
      return null;
    default:
      return prev;
  }
}

export interface BusyInputs {
  prep: PrepProgress | null;
  /** The engine loading the arrangement's bus FX (build progress). */
  build: { done: number; total: number } | null | undefined;
  /** The pipeline reports a render running (before its first progress event). */
  rendering: boolean;
  /** Play was pressed and is waiting (stems first, a build, the handoff). */
  starting: boolean;
}

export interface BusyIndicator {
  text: string;
  done?: number;
  total?: number;
}

const PHASE: Record<PrepProgress['phase'], string> = { stems: 'Preparing', edges: 'Preparing edges', treatments: 'Preparing effects' };

/** What the header says while the arranger is busy; null when it isn't. */
export function busyIndicator(state: BusyInputs): BusyIndicator | null {
  const building = state.build && state.build.total > 0 && state.build.done < state.build.total ? state.build : null;
  const work: BusyIndicator | null = state.prep
    ? { text: `${PHASE[state.prep.phase]} ${Math.min(state.prep.done, state.prep.total)}/${state.prep.total}…`, done: state.prep.done, total: state.prep.total }
    : building
      ? { text: `Building ${building.done}/${building.total}…`, done: building.done, total: building.total }
      : state.rendering
        ? { text: 'Preparing…' }
        : null;
  if (state.starting) return work ? { ...work, text: `${work.text} plays when ready` } : { text: 'Starting…' };
  return work;
}
