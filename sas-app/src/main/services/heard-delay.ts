/**
 * How long after the engine's position the sound leaves the speaker, told to the arrangement's line. The engine leaves the
 * device's own time out of every position and says it beside it: in `transportAdvancing`, once per Play, and in its
 * performance numbers. On the first Play after a device was opened that time is not measured yet, and a device can change
 * while the song plays: `outputLatencyChanged` says it then, at once. An older engine does not send that, so each reading of
 * the numbers counts too. The health monitor reads them every two seconds anyway, and a second reader would take the count of
 * drop-outs away from it.
 *
 * The engine renders whole blocks, and its position is the end of the last one. Read at any moment, it is half a block
 * ahead on the average: that half is part of the delay. The event comes right after the first block, when the position is
 * a whole block ahead: it is put back by the other half, and the song began that block before.
 */
import type { EnginePerformanceMetrics } from '../../audio-engine/engine-client';
import type { ArrangementPlaybackEventPayload } from '../../shared/types/arrangement-editor.types';

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

let current: number | undefined;
/** The delay as it was told last, for a line that is made while the song plays. */
export const heardDelaySeconds = (): number | undefined => current;

export class HeardDelay {
  private rate = 0;

  constructor(private readonly tell: (event: ArrangementPlaybackEventPayload) => void) { current = undefined; }

  /** The engine's `transportAdvancing`: the sound began to move. */
  advancing(params: Record<string, unknown>): void {
    if (params.owner !== 'arrangement') return;
    const position = count(params.positionSeconds);
    // `atSample` is the same place in frames, so the two give the rate that the song plays at now.
    const rate = position > 0 && count(params.atSample) > 0 ? count(params.atSample) / position : this.rate;
    const block = rate > 0 ? count(params.blockFrames) / rate : 0;
    current = rate > 0 ? count(params.outputLatencySamples) / rate + block / 2 : 0;
    this.tell({ type: 'advancing', startSeconds: Math.max(0, position - block), positionSeconds: Math.max(0, position - block / 2), latencySeconds: current });
  }

  /** The engine's `outputLatencyChanged`: the device's time was measured, or it is another now. */
  changed(params: Record<string, unknown>): void {
    this.read({ outputLatencySamples: count(params.outputLatencySamples), bufferSizeSamples: count(params.blockFrames), sampleRate: count(params.sampleRate) });
  }

  read({ outputLatencySamples, bufferSizeSamples, sampleRate }: Pick<EnginePerformanceMetrics, 'outputLatencySamples' | 'bufferSizeSamples' | 'sampleRate'>): void {
    this.rate = count(sampleRate);
    if (this.rate === 0 || outputLatencySamples === undefined) return;
    const latencySeconds = (count(outputLatencySamples) + count(bufferSizeSamples) / 2) / this.rate;
    if (current !== undefined && Math.abs(latencySeconds - current) < 0.0005) return;
    current = latencySeconds;
    this.tell({ type: 'latency', latencySeconds });
  }
}
