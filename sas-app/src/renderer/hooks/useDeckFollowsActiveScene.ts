/**
 * A deck's selected scene follows the project's active scene (moved out of LoopWorkstation, S-254).
 *
 * - Left deck (loop-a, the playback deck): always follow activeSceneId. Without this, scenes created /
 *   activated externally — by compose_scene, the CLI, or an MCP tool — leave the deck pointing at the
 *   previous scene, so the workstation panel renders an empty track list even though the new scene
 *   exists.
 * - Right deck (loop-b, the transition-target deck): selection is independent of activeSceneId by
 *   design; only auto-restore on project load when nothing valid is selected yet.
 *
 * S-254 (S-256 §2): a USER switch selects the deck's new scene at once, but the project's activeSceneId
 * only changes when `switchActiveScene` finishes. Meanwhile this follow pulled the deck BACK to the old
 * scene, then forward again — every panel adopted A→B→A→B (3 adopts per switch per plugin, ~150
 * plugin-host invokes, panels lagging for seconds). So while a user switch is in flight the left deck
 * does not follow; when it settles (success, failure or a throw — the caller's `finally`), it follows
 * whatever activeSceneId really is: the user's scene, the old one after a failure, or an external
 * activation that landed meanwhile.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UIDeckId } from '../../shared/types/deck.types';

/**
 * S-577 (the trial harness, s577-r2/r5b): an AGENT's scene activation (`scene:activated` -> the orchestrator's
 * `ui.deck.follow`) selects the left deck's scene at once, exactly as a click does, while the project's activeSceneId
 * only catches up on the next project reload. Without the S-254 guard the follow below pulled the deck back to the
 * old scene and sent that to the engine (deck:setActiveScene), undoing the activation on projects of the new engine.
 * So the orchestrator announces its follow (synchronously, BEFORE it sets the deck's scene) and the left deck's hook
 * arms the same guard for it; the guard lifts when the project catches up, or after `EXTERNAL_FOLLOW_GUARD_MS` (an
 * activation that never lands in the project: the deck then follows whatever activeSceneId really is).
 */
export const DECK_FOLLOW_EVENT = 'sas:orchestrator-deck-follow';
export const EXTERNAL_FOLLOW_GUARD_MS = 8_000;

export interface DeckFollowAnnouncement {
  deck: UIDeckId;
  sceneId: string;
}

/** The orchestrator's follow, announced to the deck's follow hook (call it right before the deck follows). */
export function announceDeckFollow(deck: UIDeckId, sceneId: string): void {
  if (typeof window === 'undefined' || !sceneId) return;
  window.dispatchEvent(new CustomEvent<DeckFollowAnnouncement>(DECK_FOLLOW_EVENT, { detail: { deck, sceneId } }));
}

export interface DeckFollowArgs {
  deckId: UIDeckId | null | undefined;
  /** The deck's selected scene now. */
  selectedSceneId: string | null | undefined;
  /** The project's active scene now. */
  activeSceneId: string | null | undefined;
  /** The project's scene ids (a scene must exist to be followed). */
  sceneIds: readonly string[] | undefined;
  /** Shows the scene on the deck and sends nothing (DeckContext.followDeckScene): the project already has it. */
  followDeckScene(deckId: UIDeckId, sceneId: string | null): void;
}

export interface DeckFollowControls {
  /** A user switch to `sceneId` starts: the left deck stops following until it settles. */
  beginUserSwitch(sceneId: string, request?: object): void;
  /** That switch settled (always — call it in a `finally`): the deck follows activeSceneId again. */
  endUserSwitch(sceneId: string, request?: object): void;
}

export function useDeckFollowsActiveScene(args: DeckFollowArgs): DeckFollowControls {
  const { deckId, selectedSceneId, activeSceneId, sceneIds, followDeckScene } = args;
  /** The scene a user switch is taking the deck to (null: none in flight). */
  const userTarget = useRef<{ sceneId: string; request?: object } | null>(null);
  /** Bumped when a user switch settles, so the follow runs again on the project as it is then. */
  const [settled, setSettled] = useState(0);

  useEffect(() => {
    if (!deckId || !activeSceneId || !sceneIds?.includes(activeSceneId)) return;
    if (deckId === 'left') {
      // S-254: a user switch in flight — the project hasn't caught up yet; don't pull the deck back.
      if (userTarget.current !== null) {
        if (activeSceneId !== userTarget.current.sceneId) return;
        userTarget.current = null; // caught up
      }
      if (selectedSceneId !== activeSceneId) followDeckScene(deckId, activeSceneId);
      return;
    }
    const currentSceneValid = !!selectedSceneId && sceneIds.includes(selectedSceneId);
    if (!currentSceneValid) followDeckScene(deckId, activeSceneId);
  }, [deckId, selectedSceneId, activeSceneId, sceneIds, followDeckScene, settled]);

  const beginUserSwitch = useCallback((sceneId: string, request?: object): void => {
    userTarget.current = { sceneId, request };
  }, []);
  const endUserSwitch = useCallback((sceneId: string, request?: object): void => {
    // A newer user switch owns the guard now: leave it.
    if (userTarget.current?.sceneId !== sceneId || userTarget.current.request !== request) return;
    userTarget.current = null;
    setSettled((n: number) => n + 1);
  }, []);
  // S-577: an announced orchestrator follow on the left deck holds the follow like a user switch (see the header).
  useEffect(() => {
    if (deckId !== 'left' || typeof window === 'undefined') return undefined;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const onFollow = (e: Event): void => {
      const d = (e as CustomEvent<DeckFollowAnnouncement>).detail;
      if (!d || d.deck !== 'left' || !d.sceneId) return;
      const request = {};
      beginUserSwitch(d.sceneId, request);
      const t = setTimeout(() => {
        timers.delete(t);
        endUserSwitch(d.sceneId, request);
      }, EXTERNAL_FOLLOW_GUARD_MS);
      timers.add(t);
    };
    window.addEventListener(DECK_FOLLOW_EVENT, onFollow);
    return (): void => {
      window.removeEventListener(DECK_FOLLOW_EVENT, onFollow);
      for (const t of timers) clearTimeout(t);
    };
  }, [deckId, beginUserSwitch, endUserSwitch]);

  return { beginUserSwitch, endUserSwitch };
}
