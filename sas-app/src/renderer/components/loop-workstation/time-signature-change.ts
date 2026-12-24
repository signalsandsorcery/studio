/**
 * Meter-change flow for the Contract panel's Meter select (Migration 078) —
 * the body of LoopWorkstation's `handleTimeSignatureChange`, extracted with
 * injected state-appliers so the flow is unit-testable without mounting the
 * 4.5k-line workstation (the component binds `deps` from its closures).
 *
 * Mirrors `handleBarsChange`'s structure with ONE deliberate ordering
 * difference: the meter is persisted FIRST, then the stored-prompt regen
 * runs. `scene:setTimeSignature` clears the chord progression row when the
 * meter actually changes, so persisting after a regen would just lose the
 * fresh chords (the same ordering rule the contract flows follow — see
 * ContractPromptResult.effectiveTimeSignature). A failed regen therefore
 * leaves the scene in the picked meter with cleared chords and a toast
 * telling the user to re-enter a description.
 */

import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import type { Key } from '../../../music-engine/models/LoopProject';
import { CHOOSE_A_SCENE } from '../../hooks/useChosenScene';

/** The slice of the active Scene the flow reads (schema: models/LoopProject). */
export interface TimeSignatureSceneSnapshot {
  id: string;
  bars: number;
  timeSignature?: string;
  contractPrompt?: string | null;
}

export interface TimeSignatureChangeDeps {
  /** The originating opening and edit still own this scene. */
  current(): boolean;
  /** The active scene at gesture time (null → the CHOOSE_A_SCENE warning). */
  scene: TimeSignatureSceneSnapshot | null;
  /**
   * The Bars picker's EXACT lock predicate (scene has tracks or audio
   * tracks) — the meter shares the bars/contract lock.
   */
  locked: boolean;
  /**
   * Renderer-side in-memory model sync (LoopProjectService). Mirrors how
   * handleBarsChange calls updateSceneBars/updateChordProgression so a later
   * project-updated emit doesn't clobber the optimistic state.
   */
  service: {
    updateSceneTimeSignature(
      sceneId: string,
      timeSignature: string,
      options?: { chordProgressionCleared?: boolean }
    ): void;
    updateChordProgression(
      chords?: string[],
      key?: Key,
      sceneId?: string
    ): Promise<void>;
  } | null;
  /**
   * Optimistic React-state apply of the persisted meter; when
   * `chordProgressionCleared` the applier must also empty the scene's
   * chordProgression.chords (the DB dropped the row).
   */
  applyMeterToState(
    sceneId: string,
    timeSignature: string,
    chordProgressionCleared: boolean
  ): void;
  /**
   * React-state apply of a regenerated contract: the (trusted) effective
   * meter plus the fresh key + chords, in ONE setProject pass — mirrors
   * handleBarsChange's stored-prompt setProject block.
   */
  applyContractToState(
    sceneId: string,
    timeSignature: string,
    key: Key,
    chords: string[]
  ): void;
  /** Busy-state toggle for the contract accordion progress UI. */
  setGenerating(sceneId: string, generating: boolean): void;
  /** Auth-error filter shared with the other contract flows. */
  isAuthRelatedError(message: string): boolean;
}

/**
 * Run the meter change: lock gate → persist via scene:setTimeSignature →
 * sync service + React state (+ cleared chords) → if the scene has a stored
 * contractPrompt, regenerate the contract at the new meter with
 * barsAuthority+meterAuthority 'caller' and apply the returned
 * effectiveTimeSignature (the P6-deferred renderer trust; under 'caller'
 * authority it equals the picked meter).
 */
export async function runTimeSignatureChange(
  newMeter: string,
  deps: TimeSignatureChangeDeps
): Promise<void> {
  const { scene, locked, current } = deps;
  if (!current()) return;
  if (!scene) {
    window.toast?.warning(CHOOSE_A_SCENE);
    return;
  }
  if (locked) {
    window.toast?.warning('Meter Locked', 'Delete all tracks in this scene to change the meter');
    return;
  }

  const currentMeter = scene.timeSignature ?? '4/4';
  // A <select> only fires onChange on an actual change; this guard covers
  // programmatic callers (mirrors handleBarsChange's same-value no-op —
  // without the bars path's regen-on-reselect, which a select can't express).
  if (currentMeter === newMeter) return;

  const storedPrompt = scene.contractPrompt?.trim();

  // 1) Persist FIRST — setTimeSignature clears the chord progression row
  //    when the meter changes, so any regenerated chords must be written
  //    AFTER this (see module header).
  let appliedMeter = newMeter;
  let chordsCleared = false;
  try {
    const result = await window.electronAPI.scene.setTimeSignature(scene.id, newMeter);
    if (!current()) return;
    if (!result.success) {
      window.toast?.error('Set Meter Failed', result.error || 'The time signature was not changed. Try again.');
      return;
    }
    appliedMeter = result.timeSignature ?? newMeter;
    chordsCleared = !!result.chordProgressionCleared;
  } catch (err) {
    if (!current()) return;
    console.error('[LoopWorkstation] handleTimeSignatureChange error:', err);
    window.toast?.error('Set Meter Failed', err instanceof Error ? err.message : String(err));
    return;
  }

  // Keep the service's in-memory model in sync so a later project-updated
  // emit doesn't rebuild this scene from a stale meter (see updateSceneBars).
  deps.service?.updateSceneTimeSignature(scene.id, appliedMeter, {
    chordProgressionCleared: chordsCleared,
  });
  deps.applyMeterToState(scene.id, appliedMeter, chordsCleared);

  if (!storedPrompt) {
    // No stored prompt to regenerate from — tell the user what happened to
    // the chords (they were dropped so the next contract composes a grid
    // shaped for the new meter).
    if (chordsCleared) {
      window.toast?.success(
        'Meter Updated',
        `Scene set to ${appliedMeter} — chords cleared, enter a description to compose them in ${appliedMeter}`
      );
    } else {
      window.toast?.success('Meter Updated', `Scene set to ${appliedMeter}`);
    }
    return;
  }

  if (chordsCleared) {
    window.toast?.info(
      'Meter Updated',
      `Scene set to ${appliedMeter} — chords cleared, recomposing from the stored description`
    );
  }

  // 2) Stored prompt (Migration 043) → re-run the LLM so the new chord
  //    progression is shaped for the new meter. Mirrors handleBarsChange's
  //    stored-prompt branch, including the 'caller' authorities: the user's
  //    picker choices are authoritative — the STORED text may carry a stale
  //    bar count or meter from a previous configuration (riff-daddy bug,
  //    2026-07-04, and its meter twin).
  deps.setGenerating(scene.id, true);
  try {
    const bars = (scene.bars ?? 4) as 2 | 4 | 8 | 16;
    const augmentedPrompt = `${storedPrompt} (${bars} bars)`;
    console.log('[LoopWorkstation] Regenerating chords for new meter:', appliedMeter);
    const genResult = await window.electronAPI.contractPrompt.generate({
      prompt: augmentedPrompt,
      bars,
      sceneId: scene.id,
      barsAuthority: 'caller',
      meterAuthority: 'caller',
      timeSignature: appliedMeter,
    });

    if (!current()) return;
    if (
      (!genResult.success && !genResult.usedDefaults) ||
      !genResult.parameters ||
      !genResult.chords
    ) {
      console.error('[LoopWorkstation] Meter-change regen failed:', genResult.error);
      if (window.toast && !deps.isAuthRelatedError(genResult.error || '')) {
        window.toast.error(
          'Chord Regen Failed',
          genResult.error ||
            `Chords were cleared — re-enter a description to compose them in ${appliedMeter}`
        );
      }
      return; // meter stays changed; chords stay cleared
    }

    // P6-deferred renderer trust: the IPC reports the meter the grid was
    // actually expanded in. Under 'caller' authority it equals the picked
    // meter; trust it regardless so renderer state never disagrees with the
    // grid it stores.
    const effectiveMeter = genResult.effectiveTimeSignature ?? appliedMeter;
    const slotsPerBar = tryParseTimeSignature(effectiveMeter)?.slotsPerBar ?? 4;

    // Hard guard: never persist a progression that doesn't cover the scene
    // (bars × slotsPerBar dense grid). The service sizes to exactly that, so
    // a mismatch means an upstream regression — fail loudly with the chords
    // left cleared rather than saving a mis-shaped grid.
    if (genResult.chords.length !== bars * slotsPerBar) {
      console.error(
        `[LoopWorkstation] Meter-change regen returned ${genResult.chords.length} slot-chords, ` +
          `expected ${bars * slotsPerBar} for ${bars} bars of ${effectiveMeter} — refusing to apply`
      );
      window.toast?.error(
        'Chord Regen Failed',
        `Generated progression did not fit ${bars} bars of ${effectiveMeter} — re-enter a description to compose the chords`
      );
      return;
    }

    const key: Key = {
      tonic: genResult.parameters.key.tonic,
      // The IPC types mode as string; the service result is always a valid
      // Key mode (same cast handleBarsChange's stored-prompt branch makes).
      mode: genResult.parameters.key.mode as Key['mode'],
    };
    if (deps.service) {
      await deps.service.updateChordProgression(genResult.chords, key, scene.id);
      if (!current()) return;
    }
    if (effectiveMeter !== appliedMeter) {
      // Unreachable under 'caller' authority, but keep the in-memory model
      // honest if the contract service ever reports a different meter.
      deps.service?.updateSceneTimeSignature(scene.id, effectiveMeter);
    }

    // Reflect meter + fresh progression in renderer state in one pass —
    // updateChordProgression's synchronous project-updated emit rebuilds
    // scenes from the service model, so this final apply (running after it)
    // is what the user ends up seeing (mirrors handleBarsChange's block).
    deps.applyContractToState(scene.id, effectiveMeter, key, genResult.chords);

    window.toast?.success('Meter Updated', `Scene set to ${effectiveMeter} — chords recomposed`);
  } catch (err) {
    if (!current()) return;
    console.error('[LoopWorkstation] handleTimeSignatureChange regen error:', err);
    window.toast?.error(
      'Chord Regen Failed',
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    if (current()) deps.setGenerating(scene.id, false);
  }
}
