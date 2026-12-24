/**
 * The timeline's tools for a finger: what the corner button, the palette and the shortcuts do with a mouse and keys. With something
 * selected it shows what can be done to that. Below the timeline, or beside it when the page is wider than it is high.
 */
import type { ArrangerAction, ArrangerEditState } from '@signalsandsorcery/arranger-ui';
import React from 'react';

type Tool = { does: ArrangerAction | 'add'; icon: string; label: string; enabled: boolean; pressed?: boolean };

const toolsFor = (edit: ArrangerEditState | null): Tool[] => edit?.hasSelection
  ? [
      { does: 'split', icon: '✂︎', label: 'Split', enabled: edit.split },
      { does: 'join', icon: '⊕', label: 'Join', enabled: edit.join },
      { does: 'copy', icon: '⧉', label: 'Copy', enabled: edit.copy },
      { does: 'paste', icon: '⎘', label: 'Paste', enabled: edit.paste },
      { does: 'duplicate', icon: '❐', label: 'Double', enabled: edit.duplicate },
      { does: 'loopSelection', icon: '⟲', label: 'Loop', enabled: edit.loopSelection },
      { does: 'delete', icon: '⌫', label: 'Delete', enabled: edit.delete },
    ]
  : [
      { does: 'tool:select', icon: '⬚', label: 'Select', enabled: true, pressed: edit?.tool !== 'draw' },
      { does: 'tool:draw', icon: '✎', label: 'Draw', enabled: true, pressed: edit?.tool === 'draw' },
      { does: 'add', icon: '＋', label: 'Add', enabled: true },
      { does: 'paste', icon: '⎘', label: 'Paste', enabled: !!edit?.paste },
      { does: 'fit', icon: '⤢', label: 'Fit', enabled: true },
    ];

export function FingerTools({ edit, run, onAdd }: { edit: ArrangerEditState | null; run: (action: ArrangerAction) => void; onAdd: () => void }): JSX.Element {
  return (
    <div
      role="toolbar"
      aria-label={edit?.hasSelection ? 'What to do with the selection' : 'Tools'}
      data-testid="arrangement-finger-tools"
      className="flex flex-shrink-0 bg-sas-panel border-t border-sas-border landscape:grid landscape:grid-cols-2 landscape:content-start landscape:w-28 landscape:overflow-y-auto landscape:border-t-0 landscape:border-l"
    >
      {toolsFor(edit).map(({ does, icon, label, enabled, pressed }) => (
        <button
          key={does}
          type="button"
          data-does={does}
          aria-pressed={pressed}
          disabled={!enabled}
          onClick={(): void => (does === 'add' ? onAdd() : run(does))}
          className={`flex-1 min-w-0 h-11 flex flex-col items-center justify-center leading-tight disabled:opacity-40 ${pressed ? 'text-sas-accent' : 'text-sas-text'}`}
        >
          <span aria-hidden="true" className="text-[15px]">{icon}</span>
          <span className="text-[10px]">{label}</span>
        </button>
      ))}
    </div>
  );
}
