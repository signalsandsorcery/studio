/** `project_set_aside_list` and `project_set_aside_restore`: what an open set aside, and bringing it back. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { SetAsideRestored } from '../../../shared/types/set-aside';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { coreAppDataClient } from '../../services/core-app-data';
import { bringBackSetAside } from '../../services/core-write-context';
import { broughtBackText } from '../../services/core-set-aside';
import { AUDIO_CLASSIFYING_MESSAGE, type CoreWriteFailure } from '../../services/core-intents';
import { mkRemediation } from '../../services/next-steps-engine';
import { coreFailureResult } from '../lib/core-tool-result';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

const list: Handler = async () => {
  const action = 'project_set_aside_list';
  const r = await coreAppDataClient().setAsideList();
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure);
  const all = r.data.sets.reduce((n, s) => n + s.edits.length, 0);
  return {
    success: true,
    action,
    message: all === 0 ? 'No edit is set aside.' : `${all === 1 ? '1 edit is' : `${all} edits are`} set aside; ${r.data.restorable} can come back now.`,
    changes: { ...r.data },
  };
};

const restore: Handler = async (params) => {
  const action = 'project_set_aside_restore';
  const { saved, seqs } = params;
  const numbers = Array.isArray(seqs) && seqs.length > 0 && seqs.every((s) => Number.isSafeInteger(s) && (s as number) > 0);
  if ((seqs !== undefined && (!numbers || saved === undefined)) || (saved !== undefined && typeof saved !== 'string')) {
    const message = 'seqs is a list of edit numbers of the set that saved names.';
    return { success: false, action, message, error: 'invalid_params', remediation: mkRemediation('validation_failed', { reason: message, fix: 'Take saved and seqs from project_set_aside_list, or pass neither to bring back all that can come back.', retryable: false }) };
  }
  let sets: Array<{ saved: string; seqs: number[] }>;
  if (seqs !== undefined) sets = [{ saved: saved as string, seqs: seqs as number[] }];
  else {
    const l = await coreAppDataClient().setAsideList();
    if (!l.ok) return coreFailureResult(action, l as CoreWriteFailure);
    // The newest set first, as the engine lists them: its edits are the newer work.
    sets = l.data.sets.filter((s) => saved === undefined || s.saved === saved)
      .map((s) => ({ saved: s.saved, seqs: s.edits.filter((e) => e.canRestore).map((e) => e.seq) })).filter((s) => s.seqs.length > 0);
  }
  const done: SetAsideRestored = { restored: [], kept: [] };
  let steps = 0;
  let caughtUp = true;
  let failed: OperationResult | null = null;
  for (const set of sets) {
    const r = await bringBackSetAside(set.saved, set.seqs);
    if (!r.ok) {
      failed = coreFailureResult(action, r as CoreWriteFailure);
      // The engine reads at most 16 new sounds of a scene at a time.
      if (r.error === AUDIO_CLASSIFYING_MESSAGE) failed.message = `${r.error} If it says so again, bring back fewer edits at a time.`;
      break;
    }
    done.restored.push(...r.data.restored);
    done.kept.push(...r.data.kept);
    if (r.data.seq !== null) steps += 1;
    caughtUp &&= r.data.caughtUp;
  }
  const events = steps > 0 ? { events: [makeDomainEvent('project:edits-restored', { edits: done.restored.length })] } : {};
  if (failed) return { ...failed, changes: { ...failed.changes, ...done }, ...events };
  return {
    success: true,
    action,
    message: `${broughtBackText(done)}${steps > 1 ? ` (${steps} steps, one for each set)` : ''}`,
    changes: { ...done, ...(caughtUp ? {} : { viewMayLag: true }) },
    ...events,
  };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SET_ASIDE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  project_set_aside_list: list,
  project_set_aside_restore: restore,
};
