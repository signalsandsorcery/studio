import type { TransitionPair, TransitionWish } from '../types/song-transitions.types';

/** The chosen transitions whose scenes sound different now, to be made again in their own kind and length. The older ones stay in the list, and the new ones are chosen in their place. */
export const changedWishes = (pairs: readonly TransitionPair[]): TransitionWish[] => pairs.flatMap(({ id, bars, made, chosen }) => {
  const old = made.filter((one) => one.changed && chosen.includes(one.id));
  // At another length of the bars the old one may not fit any more.
  return old.map((one) => ({ pair: id, type: one.type, ...(bars.includes(one.bars) ? { bars: one.bars } : {}), instead: one.id }));
});
