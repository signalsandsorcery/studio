/**
 * Local-only commands (S-390): the keyboard shortcuts, the Edit menu and the UIOrchestrator's reactions, routed
 * through the command bus so every gesture source shares one path (design C, mgmt's M0 default "user gestures go
 * through the bus"). Their `perform()` runs EXACTLY what the old direct call did — the same window CustomEvent the
 * owning component listens for, the same Edit-menu route, the same DeckContext call — so behaviour is unchanged.
 *
 * They are not agent tools (`agent: false`): their effects are OS dialogs, the native clipboard / text undo, or
 * reactions to an agent's own events. The orchestrator's three previously dead reactions now have real handlers:
 * focus-track → `ui.track.reveal`, focus-scene → `ui.scene.reveal`, pulse-fx → `ui.track.fx.pulse`.
 */
import type { UiArgsSchema, UiCommandDescriptor } from '../../shared/ui-commands/catalogue';
import { findTrackRow, sceneCard } from './dom-actions';
import type { CommandContext, CommandDefinition, CommandOutcome } from './types';

/** The Edit menu's commands (app-menu.ts EDIT_COMMANDS; the renderer router's EditCommand). */
export const EDIT_MENU_COMMANDS = ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteLinked', 'duplicate', 'delete', 'split', 'join', 'selectAll'] as const;
export type EditMenuCommand = (typeof EDIT_MENU_COMMANDS)[number];

/** How long a revealed scene card / FX button stays highlighted. */
export const PULSE_MS = 700;
const PULSE_ATTR = 'data-sas-command-pulse';
const PULSE_STYLE_ID = 'sas-command-pulse-style';

export interface LocalCommandDeps {
  /** The Edit menu's route for one command (EditCommandRouter.route); `wasJustHandled` = the bus's dedupe. */
  editRoute(command: EditMenuCommand, wasJustHandled: () => boolean): string;
  /** `window.electronAPI.connection.reconnect` (the Cmd+Shift+R shortcut's legacy target). */
  reconnect(): void;
}

/**
 * D-674: the words of the Deck B refusal (main's tools/lib/deck-b-retired.ts, which the renderer cannot import; keep the
 * two in step).
 */
export const DECK_B_RETIRED_CODE = 'DECK_B_RETIRED';
export const DECK_B_RETIRED_MESSAGE = 'Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.';

const NO_ARGS: UiArgsSchema = { type: 'object', properties: {} };

function local(id: string, title: string, args: UiArgsSchema = NO_ARGS): UiCommandDescriptor {
  return {
    id,
    title,
    description: title,
    args,
    requires: [],
    effect: null,
    undo: { kind: 'view-only' },
    narration: title,
    agent: false,
    timeoutMs: 5_000,
  };
}

const done = (changed: boolean = true, detail?: Record<string, unknown>): CommandOutcome => ({ ok: true, changed, ...(detail ? { detail } : {}) });

function windowEventCommand(id: string, title: string, eventName: string): CommandDefinition {
  return {
    descriptor: local(id, title),
    perform: async (): Promise<CommandOutcome> => {
      window.dispatchEvent(new CustomEvent(eventName));
      return done();
    },
  };
}

/** Highlight an element briefly (one injected rule keyed on an attribute; plugin DOM is not restyled). */
export function pulseElement(el: HTMLElement, doc: Document = document): void {
  if (!doc.getElementById(PULSE_STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = PULSE_STYLE_ID;
    style.textContent = `[${PULSE_ATTR}] { outline: 2px solid #6AF2C5; outline-offset: 2px; transition: outline-color ${PULSE_MS}ms ease-out; }`;
    doc.head.appendChild(style);
  }
  el.setAttribute(PULSE_ATTR, '');
  setTimeout(() => el.removeAttribute(PULSE_ATTR), PULSE_MS);
}

export function createLocalCommands(deps: LocalCommandDeps): CommandDefinition[] {
  const shortcuts: CommandDefinition[] = [
    windowEventCommand('ui.settings.open', 'Open settings', 'openSettings'),
    windowEventCommand('ui.shortcuts.show', 'Show shortcuts', 'showShortcuts'),
    windowEventCommand('ui.project.save', 'Save project', 'project:save-shortcut'),
    windowEventCommand('ui.project.saveAs', 'Save project as', 'project:save-as-shortcut'),
    windowEventCommand('ui.project.open', 'Open project', 'project:open-shortcut'),
    windowEventCommand('ui.history.undo', 'Undo', 'edit:undo'),
    windowEventCommand('ui.history.redo', 'Redo', 'edit:redo'),
    windowEventCommand('ui.modals.close', 'Close modals', 'closeModals'),
    {
      descriptor: local('ui.engine.reconnect', 'Reconnect'),
      perform: async (): Promise<CommandOutcome> => {
        deps.reconnect();
        return done();
      },
    },
  ];

  const edit: CommandDefinition[] = EDIT_MENU_COMMANDS.map(
    (command: EditMenuCommand): CommandDefinition => ({
      descriptor: local(`ui.edit.${command}`, `Edit: ${command}`),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        const route = deps.editRoute(command, () => ctx.wasJustHandled());
        return done(route !== 'ignored', { route });
      },
    })
  );

  const orchestrator: CommandDefinition[] = [
    {
      descriptor: local('ui.deck.follow', 'Follow scene on deck', {
        type: 'object',
        properties: {
          deck: { type: 'string', description: "UI deck: 'left' (Deck B, 'right', is retired, D-674)", enum: ['left'] },
          sceneId: { type: 'string', description: "Scene id ('' clears)" },
        },
        required: ['deck'],
      }),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        const target = ctx.targets.get('orchestrator');
        // D-674: Deck B is retired; a call that reaches here naming it is refused in words, never answered done().
        if (ctx.args.deck === 'right') return { ok: false, code: 'failed', error: `${DECK_B_RETIRED_CODE}: ${DECK_B_RETIRED_MESSAGE}` };
        if (!target) return { ok: false, code: 'target_unavailable', error: 'UIOrchestrator not mounted' };
        target.followScene(
          'left',
          typeof ctx.args.sceneId === 'string' ? ctx.args.sceneId : '',
          ctx.trigger ?? undefined
        );
        return done();
      },
    },
    {
      descriptor: local('ui.panel.expand', 'Expand section', {
        type: 'object',
        properties: { section: { type: 'string', description: 'Section id (legacy short names allowed)' } },
        required: ['section'],
      }),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        const target = ctx.targets.get('orchestrator');
        if (!target) return { ok: false, code: 'target_unavailable', error: 'UIOrchestrator not mounted' };
        target.expandSection(String(ctx.args.section));
        return done();
      },
    },
    {
      descriptor: local('ui.scene.reveal', 'Reveal scene', {
        type: 'object',
        properties: { sceneId: { type: 'string', description: 'Scene id' } },
        required: ['sceneId'],
      }),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        const card = sceneCard(ctx.doc, String(ctx.args.sceneId));
        if (!card) return { ok: false, code: 'not_found', error: 'The scene card is not on screen' };
        if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        pulseElement(card, ctx.doc);
        return done();
      },
    },
    {
      descriptor: local('ui.track.fx.pulse', 'Pulse FX button', {
        type: 'object',
        properties: {
          trackId: { type: 'string', description: 'Track (DB or engine id)' },
          category: { type: 'string', description: 'FX category' },
        },
        required: ['trackId'],
      }),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        const row = findTrackRow(ctx.doc, String(ctx.args.trackId));
        const button = row?.querySelector<HTMLElement>('[data-testid="sdk-fx-button"]') ?? null;
        if (!button) return { ok: false, code: 'not_found', error: 'No FX button for that track on screen' };
        if (typeof button.scrollIntoView === 'function') button.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        pulseElement(button, ctx.doc);
        return done(true, { category: ctx.args.category ?? null });
      },
    },
  ];

  return [...shortcuts, ...edit, ...orchestrator];
}
