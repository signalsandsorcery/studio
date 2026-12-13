/** A panel lists the tracks a contract-less scene already holds; the placeholder only replaces an empty panel. */
import { noContractView } from '../contract-gate';

describe('noContractView', () => {
  it('is null when the scene has a contract, with or without tracks', () => {
    expect(noContractView(true, 0)).toBeNull();
    expect(noContractView(true, 3)).toBeNull();
  });

  it('is the placeholder when there is no contract and nothing to list', () => {
    expect(noContractView(false, 0)).toBe('placeholder');
    expect(noContractView(undefined, 0)).toBe('placeholder');
    expect(noContractView(null, 0)).toBe('placeholder');
  });

  it('keeps the rows (with a notice) when there is no contract but the scene holds tracks', () => {
    expect(noContractView(false, 1)).toBe('notice');
    expect(noContractView(undefined, 4)).toBe('notice');
  });
});
