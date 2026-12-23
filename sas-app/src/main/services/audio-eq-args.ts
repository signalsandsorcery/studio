/** The three bands of an `eq` operation. sas-audio-tool's `eq` takes one band in a call, so each band is a step of its own. */

import type { AudioProcessingOp } from '../../shared/types/plugin-sdk.types';

type Eq = Extract<AudioProcessingOp, { tool: 'eq' }>;

const BANDS = [['low_gain', 120], ['mid_gain', 1000], ['high_gain', 8000]] as const;

const asked = (op: Eq): Array<{ params: NonNullable<Eq['params']>; freq: number; gainDb: number }> =>
  BANDS.flatMap(([name, freq]) => {
    const gainDb = op.params?.[name];
    return gainDb ? [{ params: { [name]: gainDb }, freq, gainDb }] : [];
  });

/** Whether an eq names a gain at all: without one there is nothing to do. */
export const eqHasGain = (op: Eq): boolean => BANDS.some(([name]) => typeof op.params?.[name] === 'number');

/** The operations with every eq of several bands as one eq for each band. */
export const oneBandEach = (ops: readonly AudioProcessingOp[]): AudioProcessingOp[] =>
  ops.flatMap((op): AudioProcessingOp[] => {
    if (op.tool !== 'eq') return [op];
    const bands = asked(op);
    return bands.length > 1 ? bands.map(({ params }): Eq => ({ tool: 'eq', params })) : [op];
  });

/** The tool's arguments for an eq of one band (flat without a gain). */
export function eqArgs(op: Eq): string[] {
  const { freq, gainDb } = asked(op)[0] ?? { freq: 1000, gainDb: 0 };
  return ['--freq', String(freq), '--gain-db', String(gainDb)];
}
