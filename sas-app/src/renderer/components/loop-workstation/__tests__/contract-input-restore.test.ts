import { describe, expect, it } from '@jest/globals';
import { CONTRACT_INPUT_UNSEEN, contractInputRestore, type ContractInputSeen } from '../contract-input-restore';

/** Runs the rule over a list of renders and says at which of them the input was filled again. */
function restores(renders: [sceneId: string | null, view: string | null, stored: string][]): boolean[] {
  let seen: ContractInputSeen = CONTRACT_INPUT_UNSEEN;
  return renders.map(([sceneId, view, stored]) => {
    const step = contractInputRestore(seen, sceneId, view, stored);
    seen = step.seen;
    return step.restore;
  });
}

describe('when the Contract input takes the stored description', () => {
  it('fills it for a scene and leaves it alone while nothing it stands for changes', () => {
    expect(restores([['a', null, ''], ['a', null, ''], ['a', null, '']])).toEqual([true, false, false]);
  });

  it('fills it again for another scene, and for no scene', () => {
    expect(restores([['a', null, 'x'], ['b', null, 'x'], [null, null, ''], ['a', null, 'x']]))
      .toEqual([true, true, true, true]);
  });

  it('Web: a description stored for the scene shown fills it, without a scene switch', () => {
    expect(restores([['a', null, ''], ['a', null, 'warm lofi'], ['a', null, 'warm lofi'], ['a', null, '']]))
      .toEqual([true, true, false, true]);
  });

  it('Web: typing stores nothing, so any number of refreshes leave the input alone', () => {
    const typing = Array.from({ length: 20 }, (): [string, null, string] => ['a', null, 'warm lofi']);
    expect(restores([['a', null, 'warm lofi'], ...typing])).toEqual([true, ...typing.map(() => false)]);
  });

  it('Desktop: the Core contract view decides; the stored text alone does not', () => {
    expect(restores([
      ['a', 'view-1', ''],
      ['a', 'view-1', 'stored elsewhere'],
      ['a', 'view-2', 'stored elsewhere'],
      ['a', 'view-2', 'stored elsewhere'],
    ])).toEqual([true, false, true, false]);
  });

  it('Desktop: a view that goes away and comes back the same fills nothing, as before', () => {
    expect(restores([['a', 'view-1', 'x'], ['a', null, 'x'], ['a', null, 'y'], ['a', 'view-1', 'y']]))
      .toEqual([true, false, false, false]);
  });

  it('a scene whose view arrives after it is shown is filled once more, for the view', () => {
    expect(restores([['a', null, 'x'], ['a', 'view-1', 'x'], ['a', 'view-1', 'x']])).toEqual([true, true, false]);
  });

  it('a change stored while a view decides is not replayed later', () => {
    // The stored text changed under a view; when the view is gone for good only a further change counts.
    const steps = restores([['a', null, 'x'], ['b', 'view-1', 'x'], ['b', 'view-1', 'y'], ['c', null, 'y'], ['c', null, 'y']]);
    expect(steps).toEqual([true, true, false, true, false]);
  });
});
