import { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginHost } from '../types/plugin-sdk.types';

type Store = Pick<PluginHost, 'getSceneData' | 'setSceneData' | 'onAfterAgentMutation'>;

const lines = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Runs `work` when everything asked before about the same `key` of this host is done. */
export function inTurn<R>(host: object, key: string, work: () => Promise<R>): Promise<R> {
  const line = lines.get(host) ?? new Map<string, Promise<unknown>>();
  lines.set(host, line);
  const mine = (line.get(key) ?? Promise.resolve()).then(work, work);
  line.set(key, mine);
  const done = (): void => {
    if (line.get(key) === mine) line.delete(key);
  };
  mine.then(done, done);
  return mine;
}

/**
 * One change a panel makes with several writes, as one Undo step: `work` gets the host to write with. Two such changes
 * of a panel made at the same time are written one after the other, since a step holds only writes that follow each other.
 * `writer` is the host of a run (`useGenerationStops`), when there is one.
 */
export function inOneEdit<R>(host: PluginHost, work: (edit: PluginHost) => Promise<R>, writer: PluginHost = host): Promise<R> {
  return inTurn(host, 'edit', () => work(writer.asOneUndoStep?.() ?? writer));
}

/**
 * Keeps the loads of a panel in order. Two of them can run at once, and the one that began first can end last, with what it
 * read before the change that the other one is about: that one is not to be shown any more.
 */
export class LoadOrder {
  private begun = 0;
  private shown = 0;
  begin(): { overtaken(): boolean; shows(): void } {
    const mine = ++this.begun;
    return { overtaken: () => mine < this.shown, shows: () => { this.shown = Math.max(this.shown, mine); } };
  }
}

const lineOf = (sceneId: string, key: string): string => `${sceneId}\n${key}`;

/** Changes one entry of a scene: `change` gets what is stored when its turn comes, and gives what is kept instead. `writer` is the host of an Undo step (`inOneEdit`), when it is a part of one. */
export function changeSceneData(host: Store, sceneId: string, key: string, change: (stored: unknown) => unknown, writer: Pick<PluginHost, 'setSceneData'> = host): Promise<void> {
  return inTurn(host, lineOf(sceneId, key), async () => {
    await writer.setSceneData(sceneId, key, change(await host.getSceneData(sceneId, key).catch(() => null)));
  });
}

/**
 * The settings to keep after a run that took a while: `after` is what the run made of the settings it started from,
 * `before`. What the musician changed in the meantime (`now`) stays as they set it.
 */
export function keepChangedSince<T extends object>(now: T | null, before: object, after: T): T {
  if (!now) return after;
  const old = before as Record<string, unknown>;
  const kept = { ...after } as Record<string, unknown>;
  for (const [name, value] of Object.entries(now as Record<string, unknown>)) {
    if (JSON.stringify(value) !== JSON.stringify(old[name])) kept[name] = value;
  }
  return kept as T;
}

/**
 * A record of settings kept with a scene, and the way to change some of them. A change is put on what is stored when its
 * turn to save comes, never on what the page held before: so of two quick changes, or of one made before the stored
 * record was read, nothing is lost. What an agent's tool has stored is read again and shown. `parse` gives the record as the page shows it, null when nothing is stored.
 */
export function useSceneRecord<T extends object>(
  host: Store,
  sceneId: string | null,
  key: string,
  parse: (stored: unknown) => T | null,
  initial: T,
  /** Reads the record again when this changes: something else than the page may have written it. */
  readAgain: unknown,
): [T, (change: Partial<T>) => void] {
  const [shown, setShown] = useState<T>(initial);
  const now = useRef(shown);
  now.current = shown;
  const parsing = useRef(parse);
  parsing.current = parse;
  /** Changes that are not saved yet, for the record they belong to. */
  const unsaved = useRef<{ of: string; changes: Array<Partial<T>> }>({ of: '', changes: [] });
  const of = lineOf(sceneId ?? '', key);
  if (unsaved.current.of !== of) unsaved.current = { of, changes: [] };

  useEffect(() => {
    if (!sceneId) return undefined;
    let current = true;
    const read = (): void => void inTurn(host, of, () => host.getSceneData(sceneId, key))
      .then((stored) => {
        const record = parsing.current(stored);
        if (record && current) setShown(Object.assign({}, record, ...unsaved.current.changes) as T);
      })
      .catch(() => undefined);
    read();
    const stop = host.onAfterAgentMutation?.(read);
    return () => {
      current = false;
      stop?.();
    };
  }, [host, sceneId, key, of, readAgain]);

  const change = useCallback(
    (some: Partial<T>): void => {
      setShown((before) => ({ ...before, ...some }));
      if (!sceneId) return;
      const waiting = unsaved.current;
      waiting.changes = [...waiting.changes, some];
      const page = { ...now.current, ...some };
      changeSceneData(host, sceneId, key, (stored) => ({ ...(parsing.current(stored) ?? page), ...some }))
        .catch(() => undefined)
        .finally(() => {
          waiting.changes = waiting.changes.filter((one) => one !== some);
        });
    },
    [host, sceneId, key, of],
  );
  return [shown, change];
}
