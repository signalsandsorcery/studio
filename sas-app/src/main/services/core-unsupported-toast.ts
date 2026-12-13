/**
 * Trial 1 r3 (red team follow-up 5): on a project of the engine core the panel bus's knobs (volume, mute, solo,
 * sidechain, motion) are refused NOT_IMPLEMENTED, and the panels show nothing: the knob just does not move the sound.
 * The user now gets ONE line saying so, at most once per knob per 30 s (a dragged knob sends many calls).
 */

export const CORE_PANEL_BUS_SET_METHODS: ReadonlySet<string> = new Set([
  'setPanelBusVolume',
  'setPanelBusMute',
  'setPanelBusSolo',
  'disengagePanelBus',
  'setPanelBusSidechain',
  'setPanelBusMotion',
]);

export const CORE_UNSUPPORTED_TOAST_INTERVAL_MS = 30_000;

export interface CoreUnsupportedToast {
  type: 'info';
  title: string;
  message: string;
  duration: number;
}

const lastShown = new Map<string, number>();

/** The toast for a refused panel-bus knob on a core project, or null (another method, or shown recently). */
export function coreUnsupportedToastFor(method: string, now: number = Date.now()): CoreUnsupportedToast | null {
  if (!CORE_PANEL_BUS_SET_METHODS.has(method)) return null;
  const last = lastShown.get(method);
  if (last !== undefined && now - last < CORE_UNSUPPORTED_TOAST_INTERVAL_MS) return null;
  lastShown.set(method, now);
  return {
    type: 'info',
    title: 'Not on the new engine yet',
    message: "The panel bus controls (volume, mute, solo, sidechain, motion) don't work on projects made with the new engine yet.",
    duration: 5000,
  };
}

export function _resetCoreUnsupportedToastsForTests(): void {
  lastShown.clear();
}
