/**
 * The ★M0 core commands (S-390, design C catalogue). Each `perform()` calls the component's OWN handler — Compose's
 * scene switch / scene create / section toggle and the deck's Play toggle through their `useCommandTarget` bags —
 * or drives the SDK row's DOM markers the way a pointer does. The narrated performer only adds the visible steps.
 */
import { CORE_UI_COMMANDS, type UiCommandDescriptor } from '../../shared/ui-commands/catalogue';
import {
  chordPreviewButton,
  chordPreviewError,
  clickElement,
  findTrackRow,
  generateButton,
  isMuted,
  isPreviewing,
  isRowGenerating,
  isSoloed,
  muteButton,
  pressPointer,
  promptInput,
  releasePointer,
  rowError,
  sceneCard,
  sectionContent,
  sectionHeader,
  setInputValue,
  soloButton,
  volumeInput,
} from './dom-actions';
import { isTransportContext, transportContext } from './transport-context';
import type { ArrangementTransportTarget, CommandContext, CommandDefinition, CommandOutcome, DeckTarget } from './types';

/** The fader animates over this long when narrated (design C). */
export const FADER_ANIMATION_MS = 300;
/** Narrated typing speed (design C). */
export const TYPE_MS_PER_CHAR = 30;
/** How long Create may take before the command gives up waiting (an LLM round trip; the panel keeps going). */
export const GENERATE_WAIT_MS = 180_000;
/** How long a click on Create may take to put the row into its generating state. */
export const GENERATE_START_WAIT_MS = 3_000;
/** How long a click on Preview may take to be heard. */
export const PREVIEW_START_WAIT_MS = 5_000;
/** Poll interval while waiting on the panel's generating state. */
const GENERATE_POLL_MS = 100;
const NAV_POLL_MS = 50;

function descriptor(id: string): UiCommandDescriptor {
  const d = CORE_UI_COMMANDS.find((c: UiCommandDescriptor): boolean => c.id === id);
  if (!d) throw new Error(`[core-commands] no catalogue entry for ${id}`);
  return d;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v : '';
}

const ok = (changed: boolean, detail?: Record<string, unknown>): CommandOutcome => ({ ok: true, changed, ...(detail ? { detail } : {}) });
const fail = (code: 'target_unavailable' | 'not_found' | 'failed' | 'invalid_args', error: string): CommandOutcome => ({ ok: false, code, error });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve: () => void) => setTimeout(resolve, ms));
}

/** Wait until `probe()` is true or `timeoutMs` passes (real timers; fake timers in tests advance them). */
async function waitUntil(probe: () => boolean, timeoutMs: number, pollMs: number): Promise<boolean> {
  const started = Date.now();
  while (!probe()) {
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(pollMs);
  }
  return true;
}

function deckTarget(ctx: CommandContext): DeckTarget | null {
  // D-674: Deck B (loop-b) is retired: it has no on-screen Play button (target_unavailable).
  const deckId = str(ctx.args, 'deckId') || 'loop-a';
  return deckId === 'loop-a' ? ctx.targets.get('deck:loop-a') : null;
}

/** The scope a panel command acts in: the named row, else the panel's open section. */
function panelScope(ctx: CommandContext): ParentNode | null {
  const trackId = str(ctx.args, 'trackId');
  if (trackId) return findTrackRow(ctx.doc, trackId);
  return sectionContent(ctx.doc, str(ctx.args, 'panelId'));
}

async function toggleRowButton(
  ctx: CommandContext,
  find: (row: ParentNode) => HTMLButtonElement | null,
  isOn: (b: HTMLElement) => boolean,
  wantedKey: string,
  label: string
): Promise<CommandOutcome> {
  const row = findTrackRow(ctx.doc, str(ctx.args, 'trackId'));
  if (!row) return fail('not_found', `No row for track '${str(ctx.args, 'trackId')}'`);
  const button = find(row);
  if (!button) return fail('not_found', `The row has no ${label} button`);
  const wanted = ctx.args[wantedKey];
  if (typeof wanted === 'boolean' && isOn(button) === wanted) return ok(false, { [wantedKey]: wanted });
  if (button.disabled) return fail('failed', `${label} is disabled on this row right now`);
  const wasOn = isOn(button);
  await ctx.stage.step(label, button);
  clickElement(button);
  return ok(true, { [wantedKey]: typeof wanted === 'boolean' ? wanted : !wasOn });
}

// ── S-419 (D-223): the transport Space drives ──────────────────────────────────────────────────────────────────────

function arrangementActive(t: ArrangementTransportTarget): boolean {
  return t.isPlaying() || t.isPending();
}

function arrangementTarget(ctx: CommandContext): ArrangementTransportTarget | null {
  return ctx.targets.get('arrangement-transport');
}

const NO_ARRANGEMENT_ROW = 'The arrangement row is not on screen';

/** The arrangement row's Play, with its button's rules (S-255: never during a freeze; main would refuse it anyway). */
async function arrangementPlay(ctx: CommandContext, t: ArrangementTransportTarget): Promise<CommandOutcome> {
  if (arrangementActive(t)) return ok(false, { context: 'arrangement', playing: t.isPlaying(), pending: t.isPending() });
  if (t.freezeBusy()) return fail('failed', 'A freeze is running: the arrangement plays again when it ends');
  if (!t.canPlay()) return fail('target_unavailable', 'There is no arrangement to play yet');
  await ctx.stage.step('Play', t.playButton());
  await t.play();
  return ok(true, { context: 'arrangement', action: 'started', playing: t.isPlaying(), pending: t.isPending() });
}

/**
 * The arrangement row's Stop (S-192: it cancels a queued Play too). It is sent even when the row reads stopped:
 * a Play just requested may not show yet, and main's stop is idempotent and ordered after it (arrangement_stop
 * does the same). `changed` says whether it was playing or queued.
 */
async function arrangementStop(ctx: CommandContext, t: ArrangementTransportTarget): Promise<CommandOutcome> {
  const was = arrangementActive(t);
  if (was) await ctx.stage.step('Stop', t.playButton());
  await t.stop();
  return ok(was, { context: 'arrangement', action: was ? 'stopped' : 'already-stopped', playing: false });
}

/** The arrangement row's Play/Stop button: a queued Play is cancelled like a playing one is stopped (S-192). */
function arrangementToggle(ctx: CommandContext, t: ArrangementTransportTarget): Promise<CommandOutcome> {
  if (arrangementActive(t)) return arrangementStop(ctx, t);
  // The song ended by itself as the key was pressed: that press was a Stop.
  if (t.justEnded()) return Promise.resolve(ok(false, { context: 'arrangement', playing: false }));
  return arrangementPlay(ctx, t);
}

/**
 * Play / stop the selected scene on loop-a through the deck's own Play button (LoopWorkstation.handlePlayPause →
 * runDeckPlay; a busy refusal shows the same notice the button shows). `sceneId` selects that scene first.
 * `wanted` sets the state; undefined toggles (a newly selected scene is played).
 */
async function scenePlayToggle(ctx: CommandContext, sceneId: string, wanted: boolean | undefined): Promise<CommandOutcome> {
  const deck = ctx.targets.get('deck:loop-a');
  if (!deck) return fail('target_unavailable', 'The scene deck is not on screen');
  const compose = ctx.targets.get('compose');
  let selected = false;
  if (sceneId) {
    if (!compose) return fail('target_unavailable', 'Compose is not on screen');
    if (compose.currentSceneId() !== sceneId) {
      await ctx.stage.step('Select scene', sceneCard(ctx.doc, sceneId));
      await compose.selectScene(sceneId);
      selected = true;
    }
  }
  const playing = deck.isPlaying();
  const want = wanted ?? (selected ? true : !playing);
  const currentScene = compose?.currentSceneId() ?? null;
  if (want === playing) return ok(selected, { context: 'scene', sceneId: currentScene, playing });
  await ctx.stage.step(want ? 'Play' : 'Stop', deck.playButton());
  await deck.togglePlay();
  return ok(true, { context: 'scene', sceneId: currentScene, action: want ? 'started' : 'stopped', playing: deck.isPlaying() });
}

function createTransportCommands(): CommandDefinition[] {
  return [
    {
      descriptor: descriptor('ui.transport.toggle'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const raw = str(ctx.args, 'context');
        const context = isTransportContext(raw) ? raw : transportContext().get();
        if (context === 'scene') return scenePlayToggle(ctx, '', undefined);
        const t = arrangementTarget(ctx);
        return t ? arrangementToggle(ctx, t) : fail('target_unavailable', NO_ARRANGEMENT_ROW);
      },
    },
    {
      descriptor: descriptor('ui.arrangement.play'),
      target: (ctx: CommandContext): Element | null => arrangementTarget(ctx)?.playButton() ?? null,
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const t = arrangementTarget(ctx);
        return t ? arrangementPlay(ctx, t) : fail('target_unavailable', NO_ARRANGEMENT_ROW);
      },
    },
    {
      descriptor: descriptor('ui.arrangement.stop'),
      target: (ctx: CommandContext): Element | null => arrangementTarget(ctx)?.playButton() ?? null,
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const t = arrangementTarget(ctx);
        return t ? arrangementStop(ctx, t) : fail('target_unavailable', NO_ARRANGEMENT_ROW);
      },
    },
    {
      descriptor: descriptor('ui.arrangement.toggle'),
      target: (ctx: CommandContext): Element | null => arrangementTarget(ctx)?.playButton() ?? null,
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const t = arrangementTarget(ctx);
        return t ? arrangementToggle(ctx, t) : fail('target_unavailable', NO_ARRANGEMENT_ROW);
      },
    },
    {
      descriptor: descriptor('ui.scene.playToggle'),
      target: (ctx: CommandContext): Element | null => ctx.targets.get('deck:loop-a')?.playButton() ?? null,
      perform: (ctx: CommandContext): Promise<CommandOutcome> =>
        scenePlayToggle(ctx, str(ctx.args, 'sceneId'), typeof ctx.args.playing === 'boolean' ? ctx.args.playing : undefined),
    },
  ];
}

export function createCoreCommands(): CommandDefinition[] {
  return [
    {
      descriptor: descriptor('ui.scene.select'),
      panelFor: (): string => 'scenes',
      target: (ctx: CommandContext): Element | null => sceneCard(ctx.doc, str(ctx.args, 'sceneId')),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const compose = ctx.targets.get('compose');
        if (!compose) return fail('target_unavailable', 'Compose is not on screen');
        const sceneId = str(ctx.args, 'sceneId');
        if (compose.currentSceneId() === sceneId) return ok(false, { sceneId });
        await ctx.stage.step('Select scene', sceneCard(ctx.doc, sceneId));
        await compose.selectScene(sceneId);
        return ok(true, { sceneId });
      },
    },
    {
      descriptor: descriptor('ui.scene.create'),
      panelFor: (): string => 'scenes',
      target: (ctx: CommandContext): Element | null =>
        ctx.doc.querySelector('[data-testid="vertical-scene-nav-add-btn"], [data-testid="add-scene-button"]'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const compose = ctx.targets.get('compose');
        if (!compose) return fail('target_unavailable', 'Compose is not on screen');
        await ctx.stage.step(
          'Add scene',
          ctx.doc.querySelector('[data-testid="vertical-scene-nav-add-btn"], [data-testid="add-scene-button"]')
        );
        await compose.createScene();
        return ok(true);
      },
    },
    {
      descriptor: descriptor('ui.panel.open'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const compose = ctx.targets.get('compose');
        if (!compose) return fail('target_unavailable', 'Compose is not on screen');
        const panelId = str(ctx.args, 'panelId');
        if (compose.isPanelOpen(panelId)) return ok(false, { panelId });
        await ctx.stage.step('Open panel', sectionHeader(ctx.doc, panelId));
        compose.openPanel(panelId);
        return ok(true, { panelId });
      },
    },
    {
      // D-505: the arranger row's show / hide (`open` sets it; omitted toggles).
      descriptor: descriptor('ui.arranger.setOpen'),
      target: (ctx: CommandContext): Element | null => ctx.targets.get('rows')?.arrangerToggle() ?? null,
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const rows = ctx.targets.get('rows');
        if (!rows) return fail('target_unavailable', 'The workstation is not on screen');
        const now = rows.arrangerOpen();
        const want = typeof ctx.args.open === 'boolean' ? ctx.args.open : !now;
        if (want === now) return ok(false, { open: now });
        await ctx.stage.step(want ? 'Show the arranger' : 'Hide the arranger', rows.arrangerToggle());
        rows.setArrangerOpen(want);
        return ok(true, { open: want });
      },
    },
    {
      descriptor: descriptor('ui.panel.close'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const compose = ctx.targets.get('compose');
        if (!compose) return fail('target_unavailable', 'Compose is not on screen');
        const panelId = str(ctx.args, 'panelId');
        if (!compose.isPanelOpen(panelId)) return ok(false, { panelId });
        await ctx.stage.step('Close panel', sectionHeader(ctx.doc, panelId));
        compose.closePanel(panelId);
        return ok(true, { panelId });
      },
    },
    {
      // Navigation (requires scene → panel → row) does the whole reveal; the row is then focused.
      descriptor: descriptor('ui.track.reveal'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const row = findTrackRow(ctx.doc, str(ctx.args, 'trackId'));
        return row ? ok(true, { trackDbId: row.getAttribute('data-track-db-id') }) : fail('not_found', 'The row is gone');
      },
    },
    {
      descriptor: descriptor('ui.track.fader.set'),
      target: (ctx: CommandContext): Element | null => {
        const row = findTrackRow(ctx.doc, str(ctx.args, 'trackId'));
        return row ? volumeInput(row) : null;
      },
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const row = findTrackRow(ctx.doc, str(ctx.args, 'trackId'));
        const input = row ? volumeInput(row) : null;
        if (!input) return fail('not_found', 'The row has no volume fader');
        if (input.disabled) return fail('failed', 'The fader is disabled on this row right now (generating)');
        const target = Number(ctx.args.value);
        const from = Number(input.value);
        await ctx.stage.step('Grab fader', input);
        pressPointer(input);
        await ctx.stage.animate(FADER_ANIMATION_MS, (t: number): void => {
          const v = t >= 1 ? target : from + (target - from) * t;
          setInputValue(input, String(Math.round(v * 1000) / 1000));
        });
        // The SDK fader commits its final value on release (mouseup), exactly like a person letting go.
        releasePointer(input);
        return ok(from !== target, { value: target, from });
      },
    },
    {
      descriptor: descriptor('ui.track.mute'),
      perform: (ctx: CommandContext): Promise<CommandOutcome> => toggleRowButton(ctx, muteButton, isMuted, 'muted', 'Mute'),
    },
    {
      descriptor: descriptor('ui.track.solo'),
      perform: (ctx: CommandContext): Promise<CommandOutcome> => toggleRowButton(ctx, soloButton, isSoloed, 'soloed', 'Solo'),
    },
    {
      descriptor: descriptor('ui.panel.prompt.type'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const scope = panelScope(ctx);
        const input = scope ? promptInput(scope) : null;
        if (!input) return fail('not_found', 'No prompt field in that panel / row');
        if (input.disabled) return fail('failed', 'The prompt is disabled right now (generating)');
        const text = str(ctx.args, 'text');
        await ctx.stage.step('Prompt', input);
        input.focus();
        if (ctx.stage.narrated) {
          setInputValue(input, '');
          for (let i = 1; i <= text.length; i++) {
            await ctx.stage.pause(TYPE_MS_PER_CHAR);
            setInputValue(input, text.slice(0, i));
          }
        } else {
          setInputValue(input, text);
        }
        return ok(true, { text });
      },
    },
    {
      descriptor: descriptor('ui.panel.generate.click'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const scope = panelScope(ctx);
        const button = scope ? generateButton(scope) : null;
        if (!scope || !button) return fail('not_found', 'No Create button in that panel / row');
        if (button.disabled) return fail('failed', 'Create is disabled (no prompt, signed out, already generating, or another part is being made)');
        const row = (button.closest('[data-testid="sdk-track-row-wrapper"]') as HTMLElement | null) ?? (scope as HTMLElement);
        // S-665: the row's error before the click, so an old failure is not reported as this one's.
        const errorBefore = rowError(row);
        await ctx.stage.step('Create', button);
        clickElement(button);
        // Both performers wait for the panel's own generating state; narrated, the cursor parks on Create meanwhile.
        let started = false;
        const finished = await ctx.stage.park('Generating…', button, async (): Promise<boolean> => {
          started = await waitUntil((): boolean => isRowGenerating(row), GENERATE_START_WAIT_MS, GENERATE_POLL_MS);
          if (!started) return true; // finished before we looked (or the panel generated synchronously)
          return waitUntil((): boolean => !isRowGenerating(row), GENERATE_WAIT_MS, GENERATE_POLL_MS);
        });
        if (!finished) return fail('failed', 'Still generating after the wait; the panel keeps going');
        // S-665 (both engines): the panel's actual result. A row that shows an error now failed this Create, unless it
        // is the same error it showed before and the panel never entered its generating state (nothing ran).
        const errorAfter = rowError(row);
        if (errorAfter !== null && (started || errorAfter !== errorBefore)) return fail('failed', `Create failed: ${errorAfter}`);
        return ok(true);
      },
    },
    {
      descriptor: descriptor('ui.chords.preview'),
      panelFor: (): string => 'chords',
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const button = chordPreviewButton(ctx.doc);
        if (!button) return fail('not_found', 'The chords of the scene are not on screen');
        const { playing: wanted } = ctx.args;
        if (typeof wanted === 'boolean' && isPreviewing(button) === wanted) return ok(false, { playing: wanted });
        if (button.disabled) return fail('failed', 'The scene has no chords to play');
        const was = isPreviewing(button);
        await ctx.stage.step(was ? 'Stop' : 'Preview', button);
        clickElement(button);
        // The first time, the sound of the piano is loaded.
        const changed = await waitUntil((): boolean => isPreviewing(button) !== was || chordPreviewError(ctx.doc) !== null, PREVIEW_START_WAIT_MS, NAV_POLL_MS);
        const error = was ? null : chordPreviewError(ctx.doc);
        if (error !== null || !changed) return fail('failed', error ?? 'The chords did not begin to play');
        return ok(true, { playing: !was });
      },
    },
    {
      descriptor: descriptor('ui.deck.play'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const deck = deckTarget(ctx);
        if (!deck) return fail('target_unavailable', `No Play button for ${str(ctx.args, 'deckId') || 'loop-a'} on screen`);
        if (deck.isPlaying()) return ok(false, { playing: true });
        await ctx.stage.step('Play', deck.playButton());
        await deck.togglePlay();
        return ok(true, { playing: deck.isPlaying() });
      },
    },
    {
      descriptor: descriptor('ui.deck.stop'),
      async perform(ctx: CommandContext): Promise<CommandOutcome> {
        const deck = deckTarget(ctx);
        if (!deck) return fail('target_unavailable', `No Stop button for ${str(ctx.args, 'deckId') || 'loop-a'} on screen`);
        if (!deck.isPlaying()) return ok(false, { playing: false });
        await ctx.stage.step('Stop', deck.playButton());
        await deck.togglePlay();
        return ok(true, { playing: deck.isPlaying() });
      },
    },
    ...createTransportCommands(),
  ];
}
