import { useLayoutEffect, useMemo, useRef } from 'react';

interface TempoReply {
  success: boolean;
  error?: string;
  errorCode?: string;
  bpmLocked?: boolean;
}

// Keep the opening captured by the initiating render, including asynchronous
// contract callbacks. A reused service or identical project path is insufficient.
export function useDesktopTempo(
  id: string,
  revision: string,
  send: (bpm: number, projectId: string, opening: string) => Promise<TempoReply>,
  apply: (bpm: number, current: () => boolean) => void,
): (bpm: number) => Promise<boolean> {
  const owner = useMemo(() => ({ id, revision }), [id, revision]);
  const active = useRef<typeof owner | null>(null);
  const sequence = useRef(0);
  useLayoutEffect(() => {
    active.current = owner;
    const invalidate = (): void => { sequence.current++; };
    window.addEventListener('edit:undo', invalidate);
    window.addEventListener('edit:redo', invalidate);
    const unsubscribe = window.electronAPI?.engineState?.onProjectLoadingState?.(({ loading }) => {
      if (loading) invalidate();
    });
    return () => {
      invalidate();
      active.current = null;
      window.removeEventListener('edit:undo', invalidate);
      window.removeEventListener('edit:redo', invalidate);
      unsubscribe?.();
    };
  }, [owner]);

  return async bpm => {
    if (!id || !revision || active.current !== owner) return false;
    const request = ++sequence.current;
    const current = (): boolean => active.current === owner && request === sequence.current;
    let reply: TempoReply;
    try {
      reply = await send(bpm, id, revision);
    } catch (error) {
      if (!current()) return false;
      throw error;
    }
    if (!current() || reply.errorCode === 'stale_project') return false;
    if (!reply.success) {
      if (reply.bpmLocked) {
        window.toast?.warning('BPM Locked', reply.error || 'Tempo cannot be changed in this project.');
        return false;
      }
      throw new Error(reply.error || 'Tempo update failed');
    }
    apply(bpm, current);
    return true;
  };
}
