/**
 * S-406 — whether the bound arrangement's song has words (any section with lines), for the "Takes in order" warning:
 * clearing the take pins re-deals the words by position. Reads `lyrics_get` through tools:execute on mount, on every
 * arrangement change and on `lyrics:changed`; false when the app offers no tool door (older main, tests).
 */
import { useEffect, useState } from 'react';
import { runTool } from '../../../utils/run-tool';
import { isSongLyricsView, readToolReply } from './lyrics-tab-model';

type EventsApi = { onDomainEvent(type: string, cb: (event: unknown) => void): () => void };

function isEventsApi(v: unknown): v is EventsApi {
  return typeof v === 'object' && v !== null && 'onDomainEvent' in v && typeof v.onDomainEvent === 'function';
}
function electronApi(): { tools?: unknown; events?: unknown } | undefined {
  return (window as unknown as { electronAPI?: { tools?: unknown; events?: unknown } }).electronAPI;
}

export function useSongHasWords(boundProjectId: string | null, arrangementDoc: unknown): boolean {
  const [hasWords, setHasWords] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const events = electronApi()?.events;
    if (!isEventsApi(events)) return undefined;
    return events.onDomainEvent('lyrics:changed', (): void => setTick((t: number) => t + 1));
  }, []);

  useEffect(() => {
    if (!boundProjectId || !arrangementDoc) {
      setHasWords(false);
      return undefined;
    }
    let live = true;
    void runTool('lyrics_get')
      .then((answer) => {
        const reply = readToolReply(answer);
        const words = reply.success && isSongLyricsView(reply.changes) && reply.changes.sections.some((s) => s.lines.some((l: string) => l.trim() !== ''));
        if (live) setHasWords(words);
      })
      .catch(() => {
        if (live) setHasWords(false);
      });
    return (): void => {
      live = false;
    };
  }, [boundProjectId, arrangementDoc, tick]);

  return hasWords;
}
