/**
 * Treatments on the phone (S-198): a TreatmentJob's steps run once per
 * `job.key` on the layer's decoded stem (dsp.ts), and its clips play the
 * named outputs. Rendered outputs are small (a bar or two) and kept by job
 * key. Pure apart from where the stem comes from.
 */
import type { TreatmentJob } from '@signalsandsorcery/arranger-contract';

import { concat, filterSweep, reverb, tapeStop, trimRange, type Channels } from './dsp';
import type { PcmBuffer } from './stemCache';

/** The stem's channels (copied out of the decoded buffer). */
export function channelsOf(buffer: PcmBuffer): Channels {
  return Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));
}

/** Every named output of the job's steps; 'stem' is the layer's stem. Unknown steps leave their output silent. */
export function renderJob(job: TreatmentJob, stem: Channels, sampleRate: number): Map<string, Channels> {
  const named = new Map<string, Channels>([['stem', stem]]);
  const input = (name: string): Channels => named.get(name) ?? stem.map(() => new Float32Array(0));
  for (const step of job.steps) {
    switch (step.op) {
      case 'trim-range':
        named.set(step.output, trimRange(input(step.input), sampleRate, step.bpm, step.start_beat, step.duration_beats, step.reverse === true));
        break;
      case 'concat':
        named.set(step.output, concat(step.inputs.map(input)));
        break;
      case 'filter-sweep':
        named.set(step.output, filterSweep(input(step.input), sampleRate, step.type, step.start_hz, step.end_hz, step.curve));
        break;
      case 'tape-stop':
        named.set(step.output, tapeStop(input(step.input), sampleRate, step.span_seconds));
        break;
      case 'reverb':
        named.set(step.output, reverb(input(step.input), sampleRate, step.room_size, step.damping, step.wet_level));
        break;
    }
  }
  return named;
}

/** Rendered jobs by key; renders on first ask (when its stem is decoded). */
export class TreatmentCache {
  private readonly jobs = new Map<string, Map<string, Channels>>();

  get(key: string): Map<string, Channels> | undefined {
    return this.jobs.get(key);
  }

  render(job: TreatmentJob, stem: PcmBuffer): Map<string, Channels> {
    const done = this.jobs.get(job.key);
    if (done) return done;
    const outputs = renderJob(job, channelsOf(stem), stem.sampleRate);
    this.jobs.set(job.key, outputs);
    if (this.jobs.size > 256) this.jobs.delete(this.jobs.keys().next().value as string);
    return outputs;
  }
}
