/**
 * S-374 (D-166) — the scene cards' level state: every scene's level (dB; absent = 0), whether this
 * engine plays scene levels, a setter (optimistic: the fader moves at once, a refusal snaps back),
 * and the cards' meter store.
 *
 * D-167: a level is what the scene plays at — in the arrangement that includes a legacy scene gain
 * from an older "Match scene levels" until the level is next set (`legacy`); `gains` is each level
 * as the contract's SceneGain, for the arrangement's section badges.
 */
import { sliderStep } from '../../services/slider-press';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SceneGain } from '@signalsandsorcery/arranger-contract';

import { createSceneMeterStore, type SceneMeterStore } from './scene-meter-store';

export type SceneLevelSupport = 'unknown' | 'yes' | 'no';

export interface SceneLevelsState {
  /** dB by DB scene id; a scene absent here is at 0 dB. */
  levels: Record<string, number>;
  /** D-167: the legacy arrangement scene gain included in a scene's level (arrangement only). */
  legacy: Record<string, number>;
  /** D-167: each level as the contract's SceneGain (the arrangement's section badges). */
  gains: Record<string, SceneGain>;
  support: SceneLevelSupport;
  setLevel(sceneId: string, levelDb: number): void;
}

interface DomainEventLike {
  type: string;
  payload: Record<string, unknown>;
}

type DomainSubscribe = (type: string, cb: (event: DomainEventLike) => void) => () => void;

function domainSubscribe(): DomainSubscribe | null {
  const events = (window as unknown as { electronAPI?: { events?: { onDomainEvent?: DomainSubscribe } } }).electronAPI?.events;
  return events?.onDomainEvent ?? null;
}

/** A per-scene dB map with one scene's value set (0 = absent); the same object when unchanged. */
function withLevel(cur: Record<string, number>, sceneId: string, db: number): Record<string, number> {
  if ((cur[sceneId] ?? 0) === db) return cur;
  const next = { ...cur };
  if (db === 0) delete next[sceneId];
  else next[sceneId] = db;
  return next;
}

/** Levels of the bound project's scenes (reloaded when the project changes). */
export function useSceneLevels(projectId: string | null | undefined): SceneLevelsState {
  const [levels, setLevels] = useState<Record<string, number>>({});
  const [legacy, setLegacy] = useState<Record<string, number>>({});
  const [gains, setGains] = useState<Record<string, SceneGain>>({});
  const [support, setSupport] = useState<SceneLevelSupport>('unknown');
  const gen = useRef(0);

  const load = useCallback((): void => {
    const api = window.electronAPI?.scene;
    if (!api?.getLevels) return;
    const mine = ++gen.current;
    void api
      .getLevels()
      .then((reply) => {
        if (mine !== gen.current || !reply.success) return;
        setLevels(reply.levels ?? {});
        setLegacy(reply.legacy ?? {});
        setGains(reply.gains ?? {});
        setSupport(reply.supported ?? 'unknown');
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setLevels({});
    setLegacy({});
    setGains({});
    if (projectId) load();
  }, [projectId, load]);

  // Anything moved a level (an agent, Match, the engine, a web edit to an older scene gain): the
  // card follows at once, then re-reads who set it (the badges).
  useEffect(() => {
    const subscribe = domainSubscribe();
    if (!subscribe) return undefined;
    return subscribe('scene:level-changed', (event: DomainEventLike): void => {
      const sceneId = event.payload.sceneId;
      const levelDb = event.payload.levelDb;
      if (typeof sceneId !== 'string' || typeof levelDb !== 'number') return;
      const legacyDb = typeof event.payload.legacyGainDb === 'number' ? event.payload.legacyGainDb : null;
      setLevels((cur) => withLevel(cur, sceneId, levelDb));
      setLegacy((cur) => withLevel(cur, sceneId, legacyDb ?? 0));
      load();
    });
  }, [load]);

  const setLevel = useCallback(
    (sceneId: string, levelDb: number): void => {
      const api = window.electronAPI?.scene;
      if (!api?.setLevel) return;
      setLevels((cur) => withLevel(cur, sceneId, levelDb));
      setLegacy((cur) => withLevel(cur, sceneId, 0)); // setting the level absorbs an older scene gain
      const step = sliderStep(`scene-level\u0000${sceneId}`);
      void (step === undefined ? api.setLevel(sceneId, levelDb) : api.setLevel(sceneId, levelDb, step))
        .then((reply) => {
          if (!reply.success) load(); // refused (e.g. an older engine): show the truth again
        })
        .catch(() => load());
    },
    [load]
  );

  return { levels, legacy, gains, support, setLevel };
}

/**
 * The cards' meter store: the engine's scene meters (acquired while mounted); while the arrangement
 * plays, its scene folders' meters (S-374b), else no meter (D-167). `enabled` false (no level support)
 * acquires nothing.
 */
export function useSceneMeters(enabled: boolean): SceneMeterStore {
  const storeRef = useRef<SceneMeterStore | null>(null);
  if (!storeRef.current) storeRef.current = createSceneMeterStore();
  const store = storeRef.current;

  useEffect(() => {
    const api = window.electronAPI?.scene;
    if (!enabled || !api?.acquireLevelStream || !api.onLevels) return undefined;
    void api.acquireLevelStream().catch(() => undefined);
    const off = api.onLevels((push) => store.setSceneLevels(push.levels ?? {}));
    return (): void => {
      off();
      void api.releaseLevelStream?.().catch(() => undefined);
    };
  }, [enabled, store]);

  useEffect(() => {
    const arrangement = window.electronAPI?.arrangement;
    if (!enabled || !arrangement?.on) return undefined;
    return arrangement.on('engine:arrangementLevels', (frame) => store.noteArrangementFrame(frame));
  }, [enabled, store]);

  useEffect(() => (): void => store.dispose(), [store]);

  return store;
}
