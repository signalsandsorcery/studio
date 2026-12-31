/**
 * S-866 A3 (ADR 0010 S-866 amendment sections 9-11): the recording store's takes, under the Recorder panel's body.
 * Lab switch only (store-recording-lab.ts), and only on a core project (off one the tools refuse and this hides).
 *
 * Each take lists its parts: on a track already, or waiting. A waiting part can be added to a track
 * (`recording_attach`); a take can be discarded (`recording_session_retire` with its waiting parts in `discard`, then
 * `recording_audio_delete` once the retire is complete), after an in-app confirm. A refusal shows its message; a full
 * or blocked store says its way out.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useBinding } from '../contexts/BindingContext';
import { ConfirmDialog } from '@signalsandsorcery/plugin-sdk';
import { storeRecordingLabInRenderer } from './RecordingPreviewNotice';
import { readRecordingTracks, runStoreTool, type RecordingTrack, type StoreToolAnswer } from '../utils/store-recording-ui';
import { plainError } from '../../shared/plain-error';
import { TAKE_NO_MORE_CHANGES } from '../../shared/take-refused';
import { subscribeCoreDocumentReload, windowDomainEvents } from '../utils/core-document-reload';

interface Part {
  chunkIndex: number;
  attached: boolean;
  trackName?: string;
}

export interface PendingTake {
  sid: string;
  state: string;
  parts: Part[];
  startedAt?: number;
  durationMs?: number | null;
}

/** Inventory pages read before giving up (a page is the core's INVENTORY_PAGE sessions). */
const MAX_PAGES = 20;

function partsOf(v: unknown): Part[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((c: unknown) => {
    const o = c !== null && typeof c === 'object' ? (c as Record<string, unknown>) : {};
    if (typeof o.chunkIndex !== 'number') return [];
    return [{ chunkIndex: o.chunkIndex, attached: o.attached === true, ...(typeof o.trackName === 'string' ? { trackName: o.trackName } : {}) }];
  });
}

export function takeWhen(t: PendingTake): string {
  if (typeof t.startedAt !== 'number') return 'Recorded before the app last started';
  const at = new Date(t.startedAt);
  const when = `Recorded ${at.toLocaleDateString()} at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (typeof t.durationMs !== 'number') return when;
  const s = Math.round(t.durationMs / 1000);
  return `${when}, ${s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`} long`;
}

function wayOut(why: string | undefined): string | null {
  if (why === 'storeFull') return 'The recording store is full: add the waiting parts to tracks, or discard takes, to make room.';
  if (why === 'storeBlocked') return 'The recording store is blocked: try again.';
  return null;
}

/** After `recording:stopped`, how many reads (and how far apart) wait for the store to finish the session. */
export const STOP_SETTLE_READS = 10;
export const STOP_SETTLE_INTERVAL_MS = 1000;
function takeIsDone(state: string): boolean {
  return state === 'stopped' || state === 'startFailed';
}

export function PendingTakesPanel(): React.ReactElement | null {
  const { boundProject } = useBinding();
  if (!boundProject) return null;
  const key = JSON.stringify([boundProject.projectId, boundProject.bindingRevision]);
  return <OpeningTakes key={key} />;
}

function OpeningTakes(): React.ReactElement | null {
  const lab = storeRecordingLabInRenderer();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Refreshing the inventory cannot prove whether retired audio was deleted.
  const [outcomes, setOutcomes] = useState<Record<string, string>>({});
  const [takes, setTakes] = useState<PendingTake[] | null>(null);
  const [tracks, setTracks] = useState<RecordingTrack[]>([]);
  const [hidden, setHidden] = useState(false);
  const [refusal, setRefusal] = useState<(StoreToolAnswer & { ofRead?: true }) | null>(null);
  const [busy, setBusy] = useState(false);
  /** The part whose refusal is shown, when adding it once more may help; `elsewhere`: it is another project's, and is added here too when the musician says so. */
  const [again, setAgain] = useState<{ sid: string; chunkIndex: number; trackId: string; elsewhere: boolean } | null>(null);
  const [picking, setPicking] = useState<{ sid: string; chunkIndex: number; trackId: string } | null>(null);
  const [discarding, setDiscarding] = useState<PendingTake | null>(null);

  const latestRead = useRef<symbol | null>(null);
  const load = useCallback(async (): Promise<PendingTake[] | null> => {
    // Inventory, parts and destinations are one snapshot. Never act on an old
    // confirmation while a newer document or freeze notification is settling.
    const request = Symbol();
    latestRead.current = request;
    setDiscarding(null);
    setPicking(null);
    setTakes(null);
    const sids: Array<{ sid: string; state: string }> = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const inv = await runStoreTool('recording_sessions', cursor !== undefined ? { cursor } : {});
      if (request !== latestRead.current) return null;
      if (!inv.ok) {
        if (inv.code === 'UNSUPPORTED_IN_LEGACY_PROJECT') setHidden(true);
        // What was refused to the musician stays: it says where the take is.
        else setRefusal((now) => now ?? { ...inv, ofRead: true });
        return null;
      }
      for (const s of Array.isArray(inv.data.sessions) ? inv.data.sessions : []) {
        const o = s !== null && typeof s === 'object' ? (s as Record<string, unknown>) : {};
        if (typeof o.sid === 'string') sids.push({ sid: o.sid, state: typeof o.state === 'string' ? o.state : '' });
      }
      if (typeof inv.data.cursor !== 'string') break;
      cursor = inv.data.cursor;
    }
    const read: PendingTake[] = [];
    for (const { sid, state } of sids) {
      const r = await runStoreTool('recording_sessions', { sessionId: sid });
      if (request !== latestRead.current) return null;
      if (!r.ok) continue; // retired between the two reads
      read.push({
        sid,
        state: typeof r.data.state === 'string' ? r.data.state : state,
        parts: partsOf(r.data.chunks),
        ...(typeof r.data.startedAt === 'number' ? { startedAt: r.data.startedAt, durationMs: typeof r.data.durationMs === 'number' ? r.data.durationMs : null } : {}),
      });
    }
    const destinations = (await readRecordingTracks()) ?? [];
    if (request !== latestRead.current) return null;
    setHidden(false);
    setTakes(read);
    setTracks(destinations);
    return read;
  }, []);

  useEffect(() => {
    if (!lab) return undefined;
    void load();
    // A freeze sends recorded clips' parts back to waiting.
    const onFreeze = (): void => void load();
    window.addEventListener('sas:freeze-changed', onFreeze);
    // #575: read again when the project's document changes (it opened, a take was attached, a session changed): the
    // first read can run before the project is open, and its refusal would stay on screen (an action's own refusal is
    // kept: that path never clears it).
    const offDoc = subscribeCoreDocumentReload(windowDomainEvents(), () => { setRefusal((now) => (now?.ofRead ? null : now)); void load(); });
    // #575: a take that just stopped (from the Recorder, an agent or the CLI) shows without pressing Refresh. The event
    // comes when the stop is accepted, before the store has finished the session, so the first read can still say
    // "Still recording": read again, about once a second, until no take is still recording (bounded).
    let alive = true;
    let settleRun = 0;
    const settle = async (): Promise<void> => {
      const run = ++settleRun;
      for (let attempt = 0; attempt < STOP_SETTLE_READS && alive && run === settleRun; attempt++) {
        if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, STOP_SETTLE_INTERVAL_MS));
        if (!alive || run !== settleRun) return;
        const read = await load();
        if (!read || read.every((t) => takeIsDone(t.state))) return;
      }
    };
    const offStop = windowDomainEvents()?.onDomainEvent?.('recording:stopped', () => void settle()) ?? ((): void => undefined);
    return () => { alive = false; latestRead.current = null; window.removeEventListener('sas:freeze-changed', onFreeze); offDoc(); offStop(); };
  }, [lab, load]);

  // Added meanwhile, by a command perhaps: there is nothing left to say or to try.
  useEffect(() => {
    if (!again || !takes) return;
    if (takes.some(({ sid, parts }) => sid === again.sid && parts.some((p) => p.chunkIndex === again.chunkIndex && !p.attached))) return;
    setAgain(null);
    setRefusal(null);
  }, [again, takes]);

  const act = async (step: () => Promise<StoreToolAnswer | null>): Promise<void> => {
    setBusy(true);
    setRefusal(null);
    setAgain(null);
    try {
      const failed = await step();
      if (!mounted.current) return;
      if (failed) setRefusal(failed);
      await load();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const attach = (sid: string, chunkIndex: number, trackId: string, crossProject = false): Promise<void> =>
    act(async () => {
      setPicking(null);
      const r = await runStoreTool('recording_attach', { sessionId: sid, chunkIndex, trackId, ...(crossProject ? { crossProject } : {}) });
      if (r.ok) return null;
      // Studio's own door closes after the engine's first refusal: the same words and the same way on.
      if (r.code === 'read_only_project') return { ...r, code: 'READ_ONLY', message: TAKE_NO_MORE_CHANGES };
      // An attach whose end is not known is not retryable: it may be on the track already.
      const elsewhere = r.code === 'ATTACH_OTHER_PROJECT';
      if ((r.retryable || elsewhere) && mounted.current) setAgain({ sid, chunkIndex, trackId, elsewhere: elsewhere || crossProject });
      return r;
    });

  const discard = (t: PendingTake): Promise<void> =>
    act(async () => {
      setDiscarding(null);
      const waiting = t.parts.filter((p) => !p.attached).map((p) => p.chunkIndex);
      const retired = await runStoreTool('recording_session_retire', { sessionId: t.sid, discard: waiting });
      if (!mounted.current) return null;
      if (!retired.ok) return retired;
      if (retired.data.complete !== true) return { ok: false, data: {}, message: 'The take was not fully discarded. Try again.' };
      const deleted = await runStoreTool('recording_audio_delete', { sessionId: t.sid });
      if (!mounted.current || deleted.ok) return null;
      const note = deleted.notDispatched
        ? 'The take was retired. Audio deletion did not start.'
        : 'The take was retired. Studio could not confirm whether the audio was deleted.';
      setOutcomes(previous => ({ ...previous, [t.sid]: takeWhen(t) + ' — ' + note }));
      return deleted;
    });

  const retry = (): Promise<void> =>
    act(async () => {
      const r = await runStoreTool('recording_store_resolve', { kind: 'retry' });
      return r.ok ? null : r;
    });

  if (!lab || hidden) return null;
  const out = wayOut(refusal?.why);
  return (
    <section className="p-3 space-y-2 border-t border-sas-border" data-testid="pending-takes">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-sas-text">Recorded takes</span>
        <button type="button" className="text-xs text-sas-muted" disabled={busy} onClick={() => void act(async () => null)} data-testid="pending-takes-refresh">
          Refresh
        </button>
      </div>
      {Object.entries(outcomes).map(([sid, note]) => (
        <p key={sid} role="alert" className="text-xs text-sas-brass" data-testid="pending-take-outcome">{note}</p>
      ))}
      {refusal && (
        <div role="alert" className="text-xs text-sas-danger space-y-1" data-testid="pending-takes-refusal">
          <p>{refusal.code === 'read_only_project' ? plainError(refusal.message) : refusal.message}</p>
          {out && <p data-testid="pending-takes-way-out">{out}</p>}
          {again && refusal.why !== 'storeBlocked' && (
            <button type="button" className="underline" disabled={busy} onClick={() => void attach(again.sid, again.chunkIndex, again.trackId, again.elsewhere)} data-testid="pending-takes-add-again">
              {refusal.code === 'ATTACH_OTHER_PROJECT' ? 'Add it here too' : 'Try again'}
            </button>
          )}
          {(refusal.code === 'READ_ONLY' || refusal.code === 'IMPORT_FAILED') && (
            <button type="button" className="underline" disabled={busy} onClick={() => window.dispatchEvent(new CustomEvent('project:save-as-shortcut'))} data-testid="pending-takes-save-as">
              Save As…
            </button>
          )}
          {refusal.why === 'storeBlocked' && (
            <button type="button" className="underline" disabled={busy} onClick={() => void retry()} data-testid="pending-takes-retry">
              Try again
            </button>
          )}
        </div>
      )}
      {takes?.length === 0 && <p className="text-xs text-sas-muted">No recorded takes are waiting.</p>}
      {takes?.filter(t => !outcomes[t.sid]).map((t) => {
        const done = takeIsDone(t.state);
        const waiting = t.parts.filter((p) => !p.attached).length;
        return (
          <div key={t.sid} className="text-xs space-y-1" data-testid={`pending-take-${t.sid}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-sas-text">{takeWhen(t)}</span>
              {done && (
                <button type="button" disabled={busy} onClick={() => setDiscarding(t)} data-testid={`pending-take-discard-${t.sid}`}>
                  Discard
                </button>
              )}
            </div>
            <p className="text-sas-muted">{done ? `${t.parts.length - waiting} of ${t.parts.length} part(s) on a track, ${waiting} waiting (or attached in another project)` : 'Still recording'}</p>
            <ul className="space-y-1">
              {t.parts.map((p) => {
                const open = picking?.sid === t.sid && picking.chunkIndex === p.chunkIndex ? picking : null;
                return (
                  <li key={p.chunkIndex} className="flex items-center gap-2" data-testid={`pending-take-part-${t.sid}-${p.chunkIndex}`}>
                    <span>{p.attached ? `Part ${p.chunkIndex}: on ${p.trackName ?? 'a track'}` : `Part ${p.chunkIndex}: waiting (or attached in another project)`}</span>
                    {!p.attached && done && !open && (
                      <button type="button" disabled={busy || tracks.length === 0} onClick={() => setPicking({ sid: t.sid, chunkIndex: p.chunkIndex, trackId: tracks[0]?.trackId ?? '' })} data-testid={`pending-take-add-${t.sid}-${p.chunkIndex}`}>
                        Add to track
                      </button>
                    )}
                    {open && (
                      <>
                        <select value={open.trackId} onChange={(e) => setPicking({ ...open, trackId: e.target.value })} aria-label="Track" data-testid="pending-take-track-select">
                          {tracks.map((tr) => (
                            <option key={tr.trackId} value={tr.trackId}>{`${tr.sceneName} · ${tr.name}`}</option>
                          ))}
                        </select>
                        <button type="button" disabled={busy || !open.trackId} onClick={() => void attach(t.sid, p.chunkIndex, open.trackId)} data-testid="pending-take-add-confirm">
                          Add
                        </button>
                        <button type="button" onClick={() => setPicking(null)}>Cancel</button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      <ConfirmDialog
        open={discarding !== null}
        title="Discard this take?"
        message={
          discarding
            ? `The ${discarding.parts.filter((p) => !p.attached).length} waiting part(s) of this take will be deleted. Parts already on a track stay there.`
            : ''
        }
        confirmLabel="Discard"
        onConfirm={() => discarding && void discard(discarding)}
        onCancel={() => setDiscarding(null)}
        testIdPrefix="pending-take-discard-confirm"
      />
    </section>
  );
}
