/**
 * What a generator panel shows in place of, or above, its rows when the scene has no contract.
 *
 * A scene can hold a panel's tracks without a contract: an agent's tool added them, or an older or converted project
 * carries them. Those tracks play, so the panel must still list them (mute, solo, level, delete); only generating new
 * ones waits for a contract. The "First, create a chord progression" placeholder therefore replaces the panel only when there is
 * nothing to list.
 *
 * - `'placeholder'`: no contract and no tracks: the placeholder alone.
 * - `'notice'`: no contract but tracks: the rows, with a one-line notice above them.
 * - `null`: the scene has a contract.
 */
export type NoContractView = 'placeholder' | 'notice' | null;

export function noContractView(hasContract: boolean | null | undefined, trackCount: number): NoContractView {
  if (hasContract) return null;
  return trackCount > 0 ? 'notice' : 'placeholder';
}
