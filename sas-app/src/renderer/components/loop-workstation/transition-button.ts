/**
 * The "+ Transition" button: when it can be pressed, and the one line that says why not.
 *
 * A host that cannot make transitions says so in the capabilities its adapter states
 * (`electronAPI.capabilities.supportsTransitions === false`, the Web adapter today). There the button is shown
 * disabled with the reason; it is never offered and then refused. A host that states nothing can make them (Desktop).
 */
export const TRANSITIONS_UNSUPPORTED_REASON =
  "A transition scene cannot be made in the browser yet. The Arranger's Transitions tab makes drum fills, risers, sweeps and breakdowns.";
export const TRANSITIONS_NEED_TWO_SCENES = 'Add at least 2 scenes to create a transition';
export const TRANSITIONS_READY = 'Create a transition between two scenes';

/** What the host's adapter states. Only an explicit `false` means it cannot. */
export function hostSupportsTransitions(electronAPI: unknown): boolean {
  if (!electronAPI || typeof electronAPI !== 'object' || !('capabilities' in electronAPI)) return true;
  const { capabilities } = electronAPI;
  if (!capabilities || typeof capabilities !== 'object' || !('supportsTransitions' in capabilities)) return true;
  return capabilities.supportsTransitions !== false;
}

export interface TransitionButtonState {
  enabled: boolean;
  /** The one line shown with the button (its tooltip and its accessible description). */
  title: string;
  /** True when the host cannot make transitions at all, however many scenes there are. */
  unsupported: boolean;
}

export function getTransitionButtonState(opts: { sceneCount: number; hostSupports: boolean }): TransitionButtonState {
  if (!opts.hostSupports) return { enabled: false, title: TRANSITIONS_UNSUPPORTED_REASON, unsupported: true };
  if (opts.sceneCount < 2) return { enabled: false, title: TRANSITIONS_NEED_TWO_SCENES, unsupported: false };
  return { enabled: true, title: TRANSITIONS_READY, unsupported: false };
}
