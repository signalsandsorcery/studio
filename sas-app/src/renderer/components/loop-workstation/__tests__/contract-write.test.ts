/**
 * #683 row 76: a contract is written whole or not at all. The key and chords go with the genre in one undoable
 * step; when the prompt after it is refused, that step is undone and the caller is told once.
 */
import { writeContractWhole, type ContractWriteDoors } from '../contract-write';

function doors(over: Partial<ContractWriteDoors> = {}) {
  const calls: string[] = [];
  const base: ContractWriteDoors = {
    music: async () => { calls.push('music'); return { changed: true }; },
    prompt: async () => { calls.push('prompt'); return { success: true }; },
    undo: async () => { calls.push('undo'); return true; },
    current: () => true,
  };
  const wrapped = Object.fromEntries(Object.entries({ ...base, ...over }).map(([name, door]) => [
    name,
    name === 'current' || !(name in over) ? door : (...args: unknown[]) => { calls.push(name); return (door as (...a: unknown[]) => unknown)(...args); },
  ])) as unknown as ContractWriteDoors;
  return { calls, doors: wrapped };
}

describe('writeContractWhole', () => {
  it('writes the music step, then the prompt, and undoes nothing', async () => {
    const d = doors();
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'written' });
    expect(d.calls).toEqual(['music', 'prompt']);
  });

  it('a refused music step writes nothing more: no prompt, no undo', async () => {
    const d = doors({ music: async () => { throw new Error('Scene contract locked'); } });
    await expect(writeContractWhole(d.doors)).rejects.toThrow('Scene contract locked');
    expect(d.calls).toEqual(['music']);
  });

  it.each([
    ['answers a failure', async () => ({ success: false, error: 'Scene or retry epoch unavailable.' }), 'Scene or retry epoch unavailable.'],
    ['answers nothing', async () => undefined, 'The description of the scene was not saved.'],
    ['throws', async () => { throw new Error('The project document is not loaded yet.'); }, 'The project document is not loaded yet.'],
  ])('a prompt that %s takes the music step back, once, and says why', async (_name, prompt, error) => {
    const d = doors({ prompt });
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'refused', error, undone: true });
    expect(d.calls).toEqual(['music', 'prompt', 'undo']);
  });

  it('a refused prompt after a music step that wrote nothing undoes nothing (the last step is not ours)', async () => {
    const d = doors({ music: async () => ({ changed: false }), prompt: async () => ({ success: false, error: 'refused' }) });
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'refused', error: 'refused', undone: true });
    expect(d.calls).toEqual(['music', 'prompt']);
  });

  it.each([
    ['answers false', async () => false],
    ['throws', async () => { throw new Error('nothing to undo'); }],
  ])('says so when the undo %s', async (_name, undo) => {
    const d = doors({ prompt: async () => ({ success: false, error: 'refused' }), undo });
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'refused', error: 'refused', undone: false });
    expect(d.calls).toEqual(['music', 'prompt', 'undo']);
  });

  it('a request that stopped owning the scene after the music step neither writes the prompt nor undoes', async () => {
    let owns = true;
    const d = doors({ music: async () => { owns = false; return { changed: true }; }, current: () => owns });
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'superseded' });
    expect(d.calls).toEqual(['music']);
  });

  it.each([
    ['refused', async () => ({ success: false, error: 'refused' })],
    ['thrown out', async () => { throw new Error('refused'); }],
  ])('a request that stopped owning the scene while the prompt was %s does not undo another\u2019s step', async (_name, refusal) => {
    let owns = true;
    const d = doors({ prompt: async () => { owns = false; return refusal(); }, current: () => owns });
    expect(await writeContractWhole(d.doors)).toEqual({ outcome: 'superseded' });
    expect(d.calls).toEqual(['music', 'prompt']);
  });
});
