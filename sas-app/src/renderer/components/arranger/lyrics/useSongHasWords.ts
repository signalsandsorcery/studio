/**
 * S-406 — whether the bound arrangement's song has words (any section with lines), for the "Takes in order" warning:
 * clearing the take pins re-deals the words by position. Reads `lyrics_get` through tools:execute on mount, on every
 * arrangement change and on `lyrics:changed`; false when the app offers no tool door (older main, tests).
 */
import { useEffect, useState } from 'react';
import { isSongLyricsView, readToolReply } from './lyrics-tab-model';

type ToolsApi = { execute(method: string, params?: Record<string, unknown>): Promise<unknown> };
type EventsApi = { onDomainEvent(type: string, cb: (event: unknown) => void): () => void };

function isToolsApi(v: unknown): v is ToolsApi {
  return typeof v === 'object' && v !== null && 'execute' in v && typeof v.execute === 'function';
}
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
    const tools = electronApi()?.tools;
    if (!boundProjectId || !arrangementDoc || !isToolsApi(tools)) {
      setHasWords(false);
      return undefined;
    }
    let live = true;
    void tools
      .execute('lyrics_get', {})
      .then((raw: unknown) => {
        const reply = readToolReply(raw);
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
