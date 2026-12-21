import { useEffect, useCallback, useRef } from 'react';
import { commandBus, commandTargets } from '../commands';
import { focusModality } from '../commands/focus-modality';
import { SpaceTransportMachine, spaceDisposition } from '../commands/space-transport';
import { installTransportContextTracking, transportContext } from '../commands/transport-context';

interface ShortcutHandler {
  key: string;
  ctrl?: boolean;
  cmd?: boolean;
  shift?: boolean;
  alt?: boolean;
  handler: () => void;
  description: string;
}

export function useKeyboardShortcuts() {

  const shortcuts: ShortcutHandler[] = [
    {
      key: ',',
      cmd: true,
      handler: () => {
        // Open settings (S-390: through the command bus; it dispatches the same event)
        void commandBus().dispatch('ui.settings.open', {}, { source: 'keyboard' });
      },
      description: 'Open settings'
    },
    {
      key: '/',
      cmd: true,
      handler: () => {
        // Show keyboard shortcuts
        void commandBus().dispatch('ui.shortcuts.show', {}, { source: 'keyboard' });
      },
      description: 'Show shortcuts'
    },
    {
      key: 'r',
      cmd: true,
      shift: true,
      handler: () => {
        // Reconnect (legacy MCP target)
        void commandBus().dispatch('ui.engine.reconnect', {}, { source: 'keyboard' });
      },
      description: 'Reconnect MCP'
    },
    {
      key: 's',
      cmd: true,
      handler: () => {
        // Save project document (.sasproj). WorkstationPage holds boundProject,
        // so dispatch an event it listens for rather than calling the API here.
        void commandBus().dispatch('ui.project.save', {}, { source: 'keyboard' });
      },
      description: 'Save project'
    },
    {
      key: 's',
      cmd: true,
      shift: true,
      handler: () => {
        void commandBus().dispatch('ui.project.saveAs', {}, { source: 'keyboard' });
      },
      description: 'Save project as'
    },
    {
      key: 'o',
      cmd: true,
      handler: () => {
        void commandBus().dispatch('ui.project.open', {}, { source: 'keyboard' });
      },
      description: 'Open project'
    },
    {
      key: 'z',
      cmd: true,
      handler: () => {
        // Undo. LoopWorkstation (which owns the project service + engine)
        // listens for this and runs the undo + the right refresh.
        void commandBus().dispatch('ui.history.undo', {}, { source: 'keyboard' });
      },
      description: 'Undo'
    },
    {
      key: 'z',
      cmd: true,
      shift: true,
      handler: () => {
        void commandBus().dispatch('ui.history.redo', {}, { source: 'keyboard' });
      },
      description: 'Redo'
    },
    {
      key: 'Escape',
      handler: () => {
        // Close modals
        void commandBus().dispatch('ui.modals.close', {}, { source: 'keyboard' });
      },
      description: 'Close modals'
    }
  ];

  // S-419 (D-223): Space plays/stops the active row; a double Space plays/stops the selected scene. The first press
  // acts at once; the commands of successive presses run in order (a second press waits for the first's Play to be
  // answered, so its Stop lands after it). It listens in the CAPTURE phase and stops a Space it owns there, so a
  // clicked (mouse-focused) scene card or button never runs its own Space handler or native activation first; one
  // focused by keyboard (`:focus-visible`, FocusModalityTracker) keeps its native Space.
  const space = useRef(new SpaceTransportMachine());
  const spaceChain = useRef<Promise<void>>(Promise.resolve());
  const ownsSpaceKeyUp = useRef(false);
  useEffect(() => installTransportContextTracking(), []);
  useEffect(() => focusModality().install(), []);

  const handleSpace = useCallback((e: KeyboardEvent): void => {
    const disposition = spaceDisposition(e, document, (el: Element): boolean => focusModality().isKeyboardFocused(el));
    if (disposition === 'not-space') return;
    if (disposition === 'not-ours') {
      ownsSpaceKeyUp.current = false; // its keyup is the native one (a keyboard-focused button activates on it)
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    ownsSpaceKeyUp.current = true;
    if (disposition === 'repeat') return;
    const arrangement = commandTargets().get('arrangement-transport');
    const dispatches = space.current.press(Date.now(), {
      context: transportContext().get(),
      arrangementActive: arrangement !== null && (arrangement.isPlaying() || arrangement.isPending()),
    });
    if (dispatches.length === 0) return;
    spaceChain.current = spaceChain.current
      .then(async (): Promise<void> => {
        for (const d of dispatches) {
          await commandBus().dispatch(d.commandId, d.args, { source: 'keyboard' });
        }
      })
      .catch((err: unknown): void => console.warn('[useKeyboardShortcuts] Space transport failed:', err));
  }, []);

  // The keyup of a Space we own is ours too: a button activates on Space's keyup.
  const handleSpaceUp = useCallback((e: KeyboardEvent): void => {
    if (e.key !== ' ' || !ownsSpaceKeyUp.current) return;
    ownsSpaceKeyUp.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', handleSpace, true);
    window.addEventListener('keyup', handleSpaceUp, true);
    return () => {
      window.removeEventListener('keydown', handleSpace, true);
      window.removeEventListener('keyup', handleSpaceUp, true);
    };
  }, [handleSpace, handleSpaceUp]);

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    // Check if user is typing in an input
    const target = e.target as HTMLElement | null;
    const isTyping =
      !!target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable ||
        target.contentEditable === 'true');

    // Don't trigger shortcuts while typing (except Escape)
    if (isTyping && e.key !== 'Escape') {
      return;
    }
    // A region with its own shortcuts (the arrangement editor: its Cmd-Z undoes
    // the ARRANGEMENT, not the composition) handles them itself.
    if (target && typeof target.closest === 'function' && target.closest('[data-own-shortcuts]')) {
      return;
    }

    for (const shortcut of shortcuts) {
      // Use navigator.platform for browser compatibility
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const ctrlOrCmd = isMac ? e.metaKey : e.ctrlKey;
      
      if (e.key.toLowerCase() === shortcut.key.toLowerCase() &&
          (shortcut.cmd ? ctrlOrCmd : true) &&
          (shortcut.ctrl ? e.ctrlKey : true) &&
          (shortcut.shift ? e.shiftKey : !e.shiftKey) &&
          (shortcut.alt ? e.altKey : !e.altKey)) {
        e.preventDefault();
        shortcut.handler();
        break;
      }
    }
  }, [shortcuts]);

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  return shortcuts;
}