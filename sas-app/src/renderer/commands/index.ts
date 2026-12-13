/**
 * The renderer's one command layer (S-390): registry + targets + navigator + performers + bus, with the ★M0 core
 * commands and the local gesture commands registered. `installCommandLayer()` connects it to main's gateway.
 */
import { emitReveal } from '../services/reveal-bus';
import { trackFocus } from '../services/track-focus';
import { CommandBus } from './bus';
import { createCoreCommands } from './core-commands';
import { agentCursor } from './cursor';
import { findElements } from './find';
import { connectGateway, type UiCommandsBridge } from './gateway-client';
import { createLocalCommands, type EditMenuCommand } from './local-commands';
import { Navigator } from './navigation';
import { createInstantPerformer, createNarratedPerformer, realClock } from './performers';
import { CommandRegistry, commandTargets } from './registry';
import { readViewState } from './view-state';

export type { CommandBus } from './bus';
export { useCommandTarget, commandTargets } from './registry';

type EditRoute = (command: EditMenuCommand, wasJustHandled: () => boolean) => string;
let editRoute: EditRoute | null = null;

/** The Edit menu router lends its route here when installed (edit-command-router.ts). Returns the release. */
export function setEditRoute(route: EditRoute): () => void {
  editRoute = route;
  return (): void => {
    if (editRoute === route) editRoute = null;
  };
}

interface CommandLayer {
  bus: CommandBus;
  registry: CommandRegistry;
}

let shared: CommandLayer | null = null;

function createLayer(): CommandLayer {
  const targets = commandTargets();
  const registry = new CommandRegistry();
  registry.registerAll(createCoreCommands());
  registry.registerAll(
    createLocalCommands({
      editRoute: (command: EditMenuCommand, wasJustHandled: () => boolean): string => (editRoute ? editRoute(command, wasJustHandled) : 'ignored'),
      reconnect: (): void => {
        void window.electronAPI?.connection?.reconnect('mcp');
      },
    })
  );
  const navigator = new Navigator({
    targets,
    doc: document,
    sleep: realClock.sleep,
    now: (): number => Date.now(),
    emitReveal,
    focusTrack: (trackDbId: string, pulse: boolean): void => trackFocus().focus(trackDbId, { pulse }),
  });
  const bus = new CommandBus({
    registry,
    targets,
    navigator,
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(agentCursor()) },
    doc: document,
    now: (): number => Date.now(),
  });
  return { bus, registry };
}

/** The renderer's command bus. */
export function commandBus(): CommandBus {
  if (!shared) shared = createLayer();
  return shared.bus;
}

export function commandRegistry(): CommandRegistry {
  if (!shared) shared = createLayer();
  return shared.registry;
}

/** Connect the layer to main's CommandGateway (posts the catalogue). No-op without the bridge. Returns the disconnect. */
export function installCommandLayer(): () => void {
  const bridge = (window.electronAPI as unknown as { uiCommands?: UiCommandsBridge } | undefined)?.uiCommands;
  if (!bridge) return (): void => undefined;
  const bus = commandBus();
  return connectGateway(bridge, {
    bus,
    registry: commandRegistry(),
    viewState: () =>
      readViewState({
        doc: document,
        targets: commandTargets(),
        focusedTrackId: (): string | null => trackFocus().current(),
        performing: () => bus.performing(),
      }),
    find: (query) => findElements(document, query, { width: window.innerWidth, height: window.innerHeight }),
  });
}
