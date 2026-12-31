/**
 * S-318 / S-320 (lyrics per verse) — "Takes in order", the arranger toolbar's button.
 *
 * A scene's takes (an alternatives group: e.g. one Synth V take per stanza) play one per instance by
 * themselves since contract 0.11.0: the k-th instance of the scene sings take k. A section can be pinned to
 * another take (the arranger's per-section "Take ▸" menu, or the agent). This button puts every take back in
 * order — it clears the pins (and dead pins of takes that no longer exist) as ONE undo step. It shows only
 * when there is a pin to clear: on each arrangement change it asks main for a plan (apply: false).
 */

import React, { useCallback, useEffect, useState } from 'react';
import type { AssignTakesOutcome, AssignTakesRequest } from '../../../shared/types/assign-takes.types';
import { plainError } from '../../../shared/plain-error';

interface Reply<T> {
  ok: boolean;
  data?: T;
  error?: string;
  userMessage?: string;
}

interface AssignTakesApi {
  assignTakes?: (req: AssignTakesRequest) => Promise<Reply<AssignTakesOutcome>>;
}

function assignTakesApi(): AssignTakesApi | null {
  const api = (window as unknown as { electronAPI?: { arrangement?: AssignTakesApi } }).electronAPI?.arrangement;
  return api?.assignTakes ? api : null;
}

export interface AssignTakesControlProps {
  /** The arrangement as the editor holds it: a new value = re-check whether there are takes to assign. */
  doc: unknown;
  /** The editor's undo (the apply is one undo step). */
  onUndo: () => void;
  /** The arrangement changed: the editor re-reads it. */
  onApplied?: () => void;
  /**
   * S-406: the song has words (its lyric document). Takes in order then asks first: the song's take pins keep each
   * section's words with it, and clearing them re-deals the words by position.
   */
  songHasWords?: boolean;
}

/** The warning shown before clearing the pins of a song with words. */
export const TAKES_IN_ORDER_LYRICS_WARNING =
  "This song has lyrics: its sections are pinned to the takes that sing their words. Putting the takes in order re-deals the words by position (verse 2 sings take 2), so a moved section may sing another section's words.";

export function AssignTakesControl({ doc, onUndo, onApplied, songHasWords = false }: AssignTakesControlProps): React.ReactElement | null {
  const api = assignTakesApi();
  const [plan, setPlan] = useState<AssignTakesOutcome | null>(null);
  const [outcome, setOutcome] = useState<AssignTakesOutcome | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // Is there anything to assign? (A plan only — changes nothing.)
  useEffect(() => {
    if (!api?.assignTakes || !doc) {
      setPlan(null);
      return;
    }
    let live = true;
    void api.assignTakes({ apply: false }).then((reply: Reply<AssignTakesOutcome>) => {
      if (live) setPlan(reply.ok && reply.data ? reply.data : null);
    });
    return (): void => {
      live = false;
    };
  }, [api, doc]);

  const run = useCallback(async (): Promise<void> => {
    if (!api?.assignTakes) return;
    setRunning(true);
    setError(null);
    try {
      const reply = await api.assignTakes({ apply: true });
      if (reply.ok && reply.data) {
        setOutcome(reply.data);
        if (reply.data.status === 'applied') onApplied?.();
      } else setError(plainError(reply.userMessage ?? reply.error, "Couldn't put the takes in order."));
    } finally {
      setRunning(false);
    }
  }, [api, onApplied]);

  const pending = plan?.status === 'planned';
  if (!api || (!pending && !outcome)) return null;
  return (
    <div className="relative flex items-center gap-1.5 min-w-0 flex-shrink" data-testid="assign-takes">
      <button
        data-testid="assign-takes-run"
        disabled={running || !pending}
        className="px-2 py-0.5 rounded text-[11px] border border-sas-border text-sas-muted hover:text-sas-text disabled:opacity-40 flex-shrink-0"
        title={`Every section sings its take in order again (verse 2 → take 2): clears the takes pinned with "Take ▸". ${plan?.summary ?? ''} One undo step.`}
        onClick={(): void => {
          if (songHasWords) setConfirming(true);
          else void run();
        }}
      >
        {running ? 'Reordering…' : 'Takes in order'}
      </button>
      {confirming && (
        <span className="flex items-center gap-1.5 min-w-0 text-[11px] text-sas-brass" data-testid="assign-takes-lyrics-warning">
          <span className="truncate" title={TAKES_IN_ORDER_LYRICS_WARNING}>
            {TAKES_IN_ORDER_LYRICS_WARNING}
          </span>
          <button
            className="underline flex-shrink-0"
            data-testid="assign-takes-confirm"
            onClick={(): void => {
              setConfirming(false);
              void run();
            }}
          >
            Put in order
          </button>
          <button className="underline flex-shrink-0 text-sas-muted" data-testid="assign-takes-cancel" onClick={(): void => setConfirming(false)}>
            Cancel
          </button>
        </span>
      )}
      {error && (
        <span className="text-[11px] text-sas-danger truncate" data-testid="assign-takes-error">
          {error}
        </span>
      )}
      {outcome && !running && (
        <span className="flex items-center gap-1.5 min-w-0 text-[11px] text-sas-muted" data-testid="assign-takes-result">
          <span className="truncate" title={outcome.summary}>
            {outcome.summary}
          </span>
          {outcome.status === 'applied' && (
            <button className="underline flex-shrink-0" data-testid="assign-takes-undo" onClick={onUndo}>
              Undo
            </button>
          )}
        </span>
      )}
    </div>
  );
}
