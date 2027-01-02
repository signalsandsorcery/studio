import { useEffect, useCallback, useRef } from 'react';
import { commandBus, commandTargets } from '../commands';
import { focusModality } from '../commands/focus-modality';
import { SpaceTransportMachine, spaceDisposition } from '../commands/space-transport';
import { installTransportContextTracking, transportContext } from '../commands/transport-context';
import { isComposingKey, isTextField } from '../services/edit-command-router';

interface ShortcutHandler {
  key: string;
  ctrl?: boolean;
  cmd?: boolean;
  shift?: boolean;
  alt?: boolean;
  handler: () => void;
  description: string;
  /**
   * Works wherever the cursor is: in a text field and in the arrangement editor too. Without it the browser takes the
   * key there (its own "save this page" window for Save).
   */
  everywhere?: boolean;
}

/** On the Web, Shift+Cmd/Ctrl+R is the browser's full reload, and there is no local service to reconnect. */
const onWeb = (): boolean => (window.electronAPI as unknown as { capabilities?: { isWeb?: boolean } } | undefined)?.capabilities?.isWeb === true;

export function useKeyboardShortcuts() {

  const all: ShortcutHandler[] = [
    {
      key: ',',
      cmd: true,
      handler: () => {
        // Open settings (S-390: through the command bus; it dispatches the same event)
        void commandBus().dispatch('ui.settings.open', {}, { source: 'keyboard' });
      },
      description: 'Open settings',
      everywhere: true
    },
    {
      key: '/',
      cmd: true,
      handler: () => {
        // Show keyboard shortcuts
        void commandBus().dispatch('ui.shortcuts.show', {}, { source: 'keyboard' });
      },
      description: 'Show shortcuts',
      everywhere: true
    },
    {
      key: 'r',
      cmd: true,
      shift: true,
      handler: () => {
        void commandBus().dispatch('ui.engine.reconnect', {}, { source: 'keyboard' });
      },
      description: 'Check the connection to the audio engine'
    },
    {
      key: 's',
      cmd: true,
      handler: () => {
        // Save project document (.sasproj). WorkstationPage holds boundProject,
        // so dispatch an event it listens for rather than calling the API here.
        void commandBus().dispatch('ui.project.save', {}, { source: 'keyboard' });
      },
      description: 'Save project',
      everywhere: true
    },
    {
      key: 's',
      cmd: true,
      shift: true,
      handler: () => {
        void commandBus().dispatch('ui.project.saveAs', {}, { source: 'keyboard' });
      },
      description: 'Save project as',
      everywhere: true
    },
    {
      key: 'o',
      cmd: true,
      handler: () => {
        void commandBus().dispatch('ui.project.open', {}, { source: 'keyboard' });
      },
      description: 'Open project',
      everywhere: true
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
  // Redo's second usual key off the Mac. On Desktop the Edit menu has it.
  const redoAgain: ShortcutHandler[] = navigator.platform.toUpperCase().includes('MAC') ? []
    : all.filter((s) => s.description === 'Redo').map((s) => ({ ...s, key: 'y', shift: false }));
  const shortcuts = onWeb() ? [...all.filter((s) => s.key !== 'r'), ...redoAgain] : all;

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
    if (isComposingKey(e)) return; // its Escape drops a word and closes no window
    const target = e.target instanceof Element ? e.target : null;
    // A text field keeps the keys that edit text (its own undo). A slider or a menu that still has focus after a click
    // is no text field: the shortcuts work there.
    const typing = isTextField(target);
    // A region with its own shortcuts (the arrangement editor: its Cmd-Z undoes the ARRANGEMENT, not the composition)
    // handles them itself. A window that is open on top keeps every key.
    const region = target?.closest('[data-own-shortcuts]') ?? null;
    if (region && region.getAttribute('data-own-shortcuts') !== 'arrangement') return;

    for (const shortcut of shortcuts) {
      // Use navigator.platform for browser compatibility
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const ctrlOrCmd = isMac ? e.metaKey : e.ctrlKey;
      
      if (e.key.toLowerCase() === shortcut.key.toLowerCase() &&
          (shortcut.cmd ? ctrlOrCmd : true) &&
          (shortcut.ctrl ? e.ctrlKey : true) &&
          (shortcut.shift ? e.shiftKey : !e.shiftKey || shortcut.key === '/') && // many keyboards type / with Shift (Shift+7)
          (shortcut.alt ? e.altKey : !e.altKey)) {
        if (typing && !shortcut.everywhere && shortcut.key !== 'Escape') return;
        if (region && (!shortcut.everywhere || e.defaultPrevented)) return;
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