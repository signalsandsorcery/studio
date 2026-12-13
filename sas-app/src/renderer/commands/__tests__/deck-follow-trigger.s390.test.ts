/**
 * S-390 per-call tagging: `ui.deck.follow` (the UIOrchestrator's selection reaction) hands the triggering intent to
 * the deck, which forwards it on its backend write; gestures and commands without a trigger pass none.
 */
import { describe, it, expect, jest } from '@jest/globals';
import { createLocalCommands, DECK_B_RETIRED_CODE, DECK_B_RETIRED_MESSAGE } from '../local-commands';
import type { CommandContext, CommandDefinition, OrchestratorTarget, TargetLookup } from '../types';
import { validateUiArgs } from '../../../shared/ui-commands/catalogue';
import { createInstantPerformer } from '../performers';
import type { IntentTrigger } from '../../../shared/ui-commands/protocol';

function ctxWith(target: OrchestratorTarget, trigger: IntentTrigger | null, args: Record<string, unknown>): CommandContext {
  const targets: TargetLookup = { get: ((name: string) => (name === 'orchestrator' ? target : null)) as TargetLookup['get'] };
  return {
    args,
    performance: 'instant',
    source: 'orchestrator',
    actor: null,
    trigger,
    stage: createInstantPerformer().createStage(null),
    targets,
    doc: document,
    wasJustHandled: () => false,
  };
}

describe('ui.deck.follow forwards the reaction trigger', () => {
  const follow = (): { perform: (c: CommandContext) => Promise<unknown> } => {
    const def = createLocalCommands({ editRoute: () => 'ignored' } as never).find((d) => d.descriptor.id === 'ui.deck.follow');
    if (!def) throw new Error('ui.deck.follow is not defined');
    return def;
  };

  it('with a trigger: followScene receives it', async () => {
    const followScene = jest.fn();
    const target = { followScene, expandSection: jest.fn() } as unknown as OrchestratorTarget;
    const trigger: IntentTrigger = { intentId: 'int_a', actor: { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true } };
    await follow().perform(ctxWith(target, trigger, { deck: 'left', sceneId: 's1' }));
    expect(followScene).toHaveBeenCalledWith('left', 's1', trigger);
  });

  it('without one: no trigger is passed', async () => {
    const followScene = jest.fn();
    const target = { followScene, expandSection: jest.fn() } as unknown as OrchestratorTarget;
    await follow().perform(ctxWith(target, null, { deck: 'left', sceneId: 's2' }));
    expect(followScene).toHaveBeenCalledWith('left', 's2', undefined);
  });
});

describe('ui.deck.follow on the retired Deck B (D-674)', () => {
  const def = (): CommandDefinition => {
    const d = createLocalCommands({ editRoute: () => 'ignored' } as never).find((x) => x.descriptor.id === 'ui.deck.follow');
    if (!d) throw new Error('ui.deck.follow is not defined');
    return d;
  };

  it("deck 'right' is refused with DECK_B_RETIRED, never done(); the deck is not followed", async () => {
    const followScene = jest.fn();
    const target = { followScene, expandSection: jest.fn() } as unknown as OrchestratorTarget;
    const out = await def().perform(ctxWith(target, null, { deck: 'right', sceneId: 's2' }));
    expect(out).toEqual({ ok: false, code: 'failed', error: `${DECK_B_RETIRED_CODE}: ${DECK_B_RETIRED_MESSAGE}` });
    expect(followScene).not.toHaveBeenCalled();
  });

  it("the schema offers only 'left': a 'right' call fails validation before it performs", () => {
    const d = def();
    expect(d.descriptor.args.properties.deck?.enum).toEqual(['left']);
    expect(validateUiArgs(d.descriptor, { deck: 'right', sceneId: 's2' })).toMatch(/'deck' must be one of left/);
    expect(validateUiArgs(d.descriptor, { deck: 'left', sceneId: 's2' })).toBeNull();
  });

  it("keeps main's Deck B words", () => {
    const main = jest.requireActual('../../../main/tools/lib/deck-b-retired') as { DECK_B_RETIRED_CODE: string; DECK_B_RETIRED_MESSAGE: string };
    expect(DECK_B_RETIRED_CODE).toBe(main.DECK_B_RETIRED_CODE);
    expect(DECK_B_RETIRED_MESSAGE).toBe(main.DECK_B_RETIRED_MESSAGE);
  });
});
