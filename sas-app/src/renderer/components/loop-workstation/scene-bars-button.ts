export type SceneBarOption = 2 | 4 | 8 | 16;

export interface SceneBarsButtonState {
  isActive: boolean;
  isPending: boolean;
  ariaPressed: boolean;
  className: string;
}

export function getSceneBarsButtonState(opts: {
  option: SceneBarOption;
  activeBars: number;
  pendingBars?: SceneBarOption;
  barsLocked: boolean;
}): SceneBarsButtonState {
  const isPending = opts.pendingBars === opts.option;
  const isActive =
    opts.pendingBars !== undefined ? isPending : opts.activeBars === opts.option;

  const toneClass = isPending
    ? 'bg-sas-accent/80 border-sas-accent text-sas-bg animate-pulse'
    : isActive
      ? 'bg-sas-accent border-sas-accent text-sas-bg'
      : 'bg-sas-panel border-sas-border text-sas-text hover:border-sas-accent';

  const lockedClass = opts.barsLocked ? ' opacity-50 cursor-not-allowed' : '';

  return {
    isActive,
    isPending,
    ariaPressed: isActive,
    className:
      `min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 px-2 py-1 text-xs font-medium rounded-sm border transition-colors touch-manipulation active:scale-95 active:opacity-80 ${toneClass}${lockedClass}`,
  };
}
