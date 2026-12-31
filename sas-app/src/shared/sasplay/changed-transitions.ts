import type { TransitionPair, TransitionWish } from '../types/song-transitions.types';

/** The chosen transitions whose scenes sound different now, to be made again in their own kind and length. The older ones stay. */
export const changedWishes = (pairs: readonly TransitionPair[]): TransitionWish[] => pairs.flatMap(({ id, bars, made, chosen }) => {
  const old = made.find((one) => one.id === chosen);
  if (!old?.changed) return [];
  // At another length of the bars the old one may not fit any more.
  return [{ pair: id, type: old.type, ...(bars.includes(old.bars) ? { bars: old.bars } : {}) }];
});
