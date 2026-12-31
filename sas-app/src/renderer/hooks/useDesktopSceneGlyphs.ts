import { useEffect, useState } from 'react';
import type { CompiledLabGlyph } from '../../shared/glyphs/glyph-compiler';
import { subscribeCoreDocumentReload, windowDomainEvents } from '../utils/core-document-reload';

type Glyphs = Record<string, CompiledLabGlyph>;
const NONE: Glyphs = {};

/** A Glyph that did not change stays the same object, so that its picture is not made again. */
export function keepSameGlyphs(before: Glyphs, now: Glyphs): Glyphs {
  const ids = Object.keys(now);
  let same = ids.length === Object.keys(before).length;
  const kept = Object.fromEntries(ids.map((id) => {
    const old = before[id];
    if (old && old.digest === now[id].digest && old.label === now[id].label) return [id, old];
    same = false;
    return [id, now[id]];
  }));
  return same ? before : kept;
}

/**
 * Desktop: the Glyphs of all the project's scenes, as a published song carries them. The page itself knows the tracks of the open
 * scene only. Empty until they arrive, and on Web (`projectId` null).
 */
export function useDesktopSceneGlyphs(projectId: string | null): Glyphs {
  const [held, setHeld] = useState<{ projectId: string | null; glyphs: Glyphs }>({ projectId: null, glyphs: NONE });
  useEffect(() => {
    const read = typeof window === 'undefined' ? undefined : window.electronAPI?.scene?.getGlyphs;
    if (projectId === null || !read) return undefined;
    let gone = false;
    let reading = false;
    let again = false;
    const refresh = async (): Promise<void> => {
      if (reading) { again = true; return; }
      reading = true;
      do {
        again = false;
        const now = await read().catch(() => null);
        if (gone) return;
        if (now) setHeld((before) => {
          const glyphs = keepSameGlyphs(before.projectId === projectId ? before.glyphs : NONE, now);
          return glyphs === before.glyphs ? before : { projectId, glyphs };
        });
      } while (again);
      reading = false;
    };
    void refresh();
    const off = subscribeCoreDocumentReload(windowDomainEvents(), () => void refresh());
    return () => { gone = true; off(); };
  }, [projectId]);
  return held.projectId === projectId ? held.glyphs : NONE;
}
