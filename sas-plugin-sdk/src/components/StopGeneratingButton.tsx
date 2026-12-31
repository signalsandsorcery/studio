import React from 'react';

/** Stands where "Generate" stands while a track generates. @since SDK 3.25.0 */
export function StopGeneratingButton({
  onStop, className = 'px-2 py-0.5 text-[10px]', title = 'Stop generating. The track keeps what it has.',
}: { onStop: () => void; className?: string; title?: string }): React.ReactElement {
  return (
    <button
      type="button"
      data-testid="sdk-stop-generating"
      onClick={onStop}
      title={title}
      className={`${className} font-medium rounded-sm border transition-colors bg-sas-panel border-sas-border text-sas-text hover:border-sas-danger hover:text-sas-danger`}
    >
      Stop
    </button>
  );
}
