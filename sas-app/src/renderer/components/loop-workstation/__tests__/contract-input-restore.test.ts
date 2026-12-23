import { beforeEach, describe, expect, it } from '@jest/globals';
import type { CoreSceneContractView } from '../../../../shared/types/core-scene-contract';
import { contractDraftOf, keepingWords } from '../contract-draft';
import { ContractWords } from '../contract-input-restore';

const ready = (ref: string, prompt: string): CoreSceneContractView => ({ authority: 'core', session: 'one', status: 'ready', ref, prompt });
const loading = (ref: string): CoreSceneContractView => ({ authority: 'core', session: 'one', status: 'loading', ref, prompt: null });

/** The field as the page has it: `show` renders, `type` is the musician. */
function field() {
  const words = new ContractWords();
  let text = '';
  return {
    show(projectId: string | null, sceneId: string | null, view: CoreSceneContractView | null, stored = view?.prompt ?? ''): string {
      text = words.show({ projectId, sceneId, view, stored }) ?? text;
      return text;
    },
    type(next: string): void { text = next; words.type(next); },
  };
}
beforeEach(() => localStorage.clear());

describe('what the Contract field shows', () => {
  it('the stored description of the scene shown, and nothing without a scene', () => {
    const { show } = field();
    expect([show('p', 'a', null, 'x'), show('p', 'b', null, 'y'), show('p', null, null), show('p', 'a', null, 'x')]).toEqual(['x', 'y', '', 'x']);
  });

  it('typing survives every refresh, and a look at another scene', () => {
    const { show, type } = field();
    show('p', 'a', null, 'warm lofi');
    type('warm lofi with rain');
    for (let i = 0; i < 20; i += 1) expect(show('p', 'a', null, 'warm lofi')).toBe('warm lofi with rain');
    expect(show('p', 'b', null, 'y')).toBe('y');
    expect(show('p', 'a', null, 'warm lofi')).toBe('warm lofi with rain');
  });

  it('Web: a new description of the scene shown replaces what is typed', () => {
    const { show, type } = field();
    show('p', 'a', null, '');
    type('half a thought');
    expect(show('p', 'a', null, 'warm lofi')).toBe('warm lofi');
    expect(contractDraftOf('p', 'a')).toBeNull();
  });

  it('Desktop: the Core view decides, not the stored text alone', () => {
    const { show } = field();
    expect([show('p', 'a', ready('1', 'x')), show('p', 'a', ready('1', 'x'), 'elsewhere'), show('p', 'a', ready('2', 'y'))]).toEqual(['x', 'x', 'y']);
  });

  it('Desktop: a view that goes away and comes back the same changes nothing', () => {
    const { show } = field();
    show('p', 'a', ready('1', 'x'));
    expect([show('p', 'a', null, 'x'), show('p', 'a', null, 'z'), show('p', 'a', ready('1', 'x'), 'z')]).toEqual(['x', 'x', 'x']);
  });
});

describe('words that were typed and not sent', () => {
  const left = (project: string, scene: string, text: string): void => { const { show, type } = field(); show(project, scene, null); type(text); };

  it('come back when the scene is shown before its project is known', () => {
    left('p', 'scene-1', 'slow and blue');
    const { show } = field();
    show(null, 'scene-1', null);
    expect(show('p', 'scene-1', null)).toBe('slow and blue');
  });

  it('are kept when they were typed before the project was known', () => {
    const { show, type } = field();
    show(null, 'scene-1', null);
    type('fast');
    expect(show('p', 'scene-1', null, 'old words')).toBe('fast');
    expect(contractDraftOf('p', 'scene-1')).toBe('fast');
  });

  it('never show in another project, also when its scene has the same id', () => {
    const { show, type } = field();
    show('p', 'scene-1', null);
    type('slow and blue');
    expect(show('q', 'scene-1', null)).toBe('');
    expect(show(null, 'scene-1', null)).toBe('');
    expect(show('q', 'scene-1', null, 'house')).toBe('house');
    expect(show('p', 'scene-1', null)).toBe('slow and blue');
  });

  it('go to the song that is made from the empty start of the page, not to one that is described already', () => {
    const { show, type } = field();
    show('browser-default', 'scene-1', null);
    type('slow and blue');
    expect(show('p', 'scene-1', null, 'house')).toBe('house');
    expect(show('browser-default', 'scene-1', null)).toBe('slow and blue');
    expect(show('q', 'scene-1', null)).toBe('slow and blue');
    expect(contractDraftOf('q', 'scene-1')).toBe('slow and blue');
  });

  it('go with a song that is saved under a new name, and only then', async () => {
    const { show, type } = field();
    show('p', 'scene-1', null, 'house');
    type('slow and blue');
    await keepingWords(async () => ({ success: false }));
    expect(show('q', 'scene-1', null, 'house')).toBe('house');
    show('p', 'scene-1', null, 'house');
    await keepingWords(async () => ({ success: true }));
    expect(show('r', 'scene-1', null, 'house')).toBe('slow and blue');
    expect(contractDraftOf('r', 'scene-1')).toBe('slow and blue');
    expect(show('q', 'scene-1', null, 'house')).toBe('house');
  });

  it('stay while a description is only loaded, and go when it is a new one', () => {
    left('p', 'a', 'slow and blue');
    const { show } = field();
    expect(show('p', 'a', loading('1'))).toBe('slow and blue');
    expect(show('p', 'a', ready('1', 'warm lofi'))).toBe('slow and blue');
    // The same description under a new reference, as when another part of the Contract changed.
    expect(show('p', 'a', ready('2', 'warm lofi'))).toBe('slow and blue');
    expect(show('p', 'a', loading('3'))).toBe('slow and blue');
    expect(show('p', 'a', ready('3', 'dark techno'))).toBe('dark techno');
    expect(contractDraftOf('p', 'a')).toBeNull();
  });

  it('are not kept once they are the description, also when no earlier one was loaded', () => {
    const { show, type } = field();
    show('p', 'a', { ...loading('1'), status: 'missing' });
    type('slow and blue');
    expect(show('p', 'a', ready('2', 'slow and blue'))).toBe('slow and blue');
    expect(contractDraftOf('p', 'a')).toBeNull();
  });

  it('stay in the field when the browser can keep nothing', () => {
    const { show, type } = field();
    show('p', 'a', ready('1', 'x'));
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    try { type('slow and blue'); } finally { Storage.prototype.setItem = set; }
    expect(show('p', 'a', ready('2', 'x'))).toBe('slow and blue');
  });
});
