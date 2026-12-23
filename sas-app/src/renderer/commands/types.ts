/**
 * The visible command layer, renderer half (chat-to-DAW M0, S-390; design C).
 *
 * A `CommandDefinition` = the shared descriptor (`src/shared/ui-commands/catalogue.ts`) + `target()` (where the
 * narrated cursor lands) + `perform()`, which calls the component's OWN handler (registered with
 * `useCommandTarget`) or drives the SDK's DOM markers exactly as a click would. Two performers run the same
 * `perform()`, so `instant` and `narrated` reach the same end state.
 */
import type { UiCommandDescriptor, UiPerformance } from '../../shared/ui-commands/catalogue';
import type { IntentTrigger, UiErrorCode, UiRequestActor } from '../../shared/ui-commands/protocol';

/** Where a dispatch came from. Agent = the main CommandGateway (an agent or the CLI through the registry). */
export type CommandSource = 'agent' | 'keyboard' | 'menu' | 'orchestrator' | 'pointer' | 'test';

/** What a performer lends `perform()`: the visible steps. Instant performers make every call immediate. */
export interface Stage {
  readonly narrated: boolean;
  /** Show a step: glide the cursor to `el` and highlight it (narrated, 200–600 ms); instant records the label only. */
  step(label: string, el: Element | null): Promise<void>;
  /** Run `frame(t)` for t from 0 to 1 over `durationMs` (narrated); instant calls `frame(1)` once. */
  animate(durationMs: number, frame: (t: number) => void): Promise<void>;
  /** Wait `ms` (narrated); instant returns at once. */
  pause(ms: number): Promise<void>;
  /** Keep the cursor parked on `el` (narrated) while `until` runs; both performers await it. */
  park<T>(label: string, el: Element | null, until: () => Promise<T>): Promise<T>;
  /** The steps shown so far. */
  readonly steps: readonly string[];
}

export type CommandOutcome =
  | { ok: true; changed: boolean; detail?: Record<string, unknown> }
  | { ok: false; code: UiErrorCode; error: string };

/** Named handler bags components lend the commands (`useCommandTarget`). */
export interface ComposeTarget {
  /** The scene Compose shows. */
  currentSceneId(): string | null;
  /** Switch Compose to this scene the way a click on its card does. */
  selectScene(sceneId: string): Promise<void>;
  /** Create a scene the way the scene list's + does. */
  createScene(): Promise<void>;
  isPanelOpen(panelId: string): boolean;
  /** Open a section (never closes others beyond the accordion's own exclusivity). */
  openPanel(panelId: string): void;
  closePanel(panelId: string): void;
  expandedSections(): string[];
}

export interface DeckTarget {
  isPlaying(): boolean;
  /** The deck's own Play/Stop toggle (the button's handler). */
  togglePlay(): Promise<void>;
  /** The deck's Play button, for the narrated cursor. */
  playButton(): Element | null;
}

/** S-419: the local arrangement's transport — the ArrangementPane's own Play/Stop handlers and state. */
export interface ArrangementTransportTarget {
  isPlaying(): boolean;
  /** A Play queued behind the arrangement's audio prep (S-176/S-192). */
  isPending(): boolean;
  /** The song ended by itself a moment ago: a press meant as Stop is still a Stop. */
  justEnded(): boolean;
  /** A freeze operation is running (S-255): Play is refused until it ends. */
  freezeBusy(): boolean;
  /** There is an arrangement to play. */
  canPlay(): boolean;
  play(): Promise<void>;
  /** Stops a playing arrangement and cancels a queued Play; safe when stopped. */
  stop(): Promise<void>;
  /** The row's Play/Stop button, for the narrated cursor. */
  playButton(): Element | null;
}

export interface DecksViewTarget {
  decks(): Array<{ deckId: 'loop-a' | 'loop-b'; selectedSceneId: string | null; playing: boolean }>;
}

export interface ArrangerViewTarget {
  selection(): unknown;
}

/** D-505: the workstation's two rows (WorkstationPage): whether the arranger row is open, and its show / hide. */
export interface WorkstationRowsTarget {
  arrangerOpen(): boolean;
  setArrangerOpen(open: boolean): void;
  /** The arranger row's show / hide toggle, for the narrated cursor. */
  arrangerToggle(): Element | null;
}

/** The UIOrchestrator's own UI reactions (its handlers reach them through the bus). */
export interface OrchestratorTarget {
  /** Point a deck's scene selection at a scene ('' clears) — DeckContext.setDeckScene. */
  followScene(deck: 'left' | 'right', sceneId: string, trigger?: IntentTrigger): void;
  /** Expand a workstation section (buffered for a panel that mounts later). */
  expandSection(section: string): void;
}

/** The target names and their handler shapes. */
export interface CommandTargetMap {
  compose: ComposeTarget;
  orchestrator: OrchestratorTarget;
  'deck:loop-a': DeckTarget;
  decks: DecksViewTarget;
  arranger: ArrangerViewTarget;
  'arrangement-transport': ArrangementTransportTarget;
  rows: WorkstationRowsTarget;
}
export type CommandTargetName = keyof CommandTargetMap;

export interface TargetLookup {
  get<K extends CommandTargetName>(name: K): CommandTargetMap[K] | null;
}

export interface CommandContext {
  args: Record<string, unknown>;
  performance: UiPerformance;
  source: CommandSource;
  actor: UiRequestActor | null;
  /** The intent whose event this command reacts to (UIOrchestrator reactions); null for gestures and agent commands. */
  trigger: IntentTrigger | null;
  stage: Stage;
  targets: TargetLookup;
  doc: Document;
  /**
   * True (once) when another source handled this same command within the bus's dedupe window — e.g. the page ran
   * the key the Edit menu now delivers. A command that must run once per gesture asks; others ignore it.
   */
  wasJustHandled(): boolean;
}

export interface CommandDefinition {
  descriptor: UiCommandDescriptor;
  /** The panel section `requires: ['panel']` opens (default `args.panelId`). */
  panelFor?(args: Record<string, unknown>): string | null;
  /** The element the narrated cursor lands on for the command's main gesture. */
  target?(ctx: CommandContext): Element | null;
  perform(ctx: CommandContext): Promise<CommandOutcome>;
}

export type CommandStatus = 'performed' | 'deduped' | 'failed' | 'unknown';

/** What a dispatch reports. */
export interface CommandReport {
  commandId: string;
  source: CommandSource;
  performance: UiPerformance;
  status: CommandStatus;
  outcome: CommandOutcome | null;
  steps: string[];
  durationMs: number;
}

export interface DispatchOptions {
  source: CommandSource;
  performance?: UiPerformance;
  actor?: UiRequestActor | null;
  /** A reaction's triggering intent (forwarded on the IPC writes the command makes). */
  trigger?: IntentTrigger | null;
}
