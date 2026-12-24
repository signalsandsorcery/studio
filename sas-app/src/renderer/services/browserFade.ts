/**
 * Fades that are heard as fades. A page's clock (`currentTime`) runs behind the sound: a few milliseconds in Chrome, up to
 * forty in Firefox. What a page schedules for "now" is partly or wholly over when the sound's own thread learns of it, and
 * a short ramp that is over is a step: a click.
 */

/** How far ahead a change must be scheduled so that none of it is over when it arrives. Nothing for a file being written. */
export const clockLag = (ctx: BaseAudioContext): number => {
  if (!('baseLatency' in ctx)) return 0;
  // Firefox is the one without this call.
  return 'cancelAndHoldAtTime' in AudioParam.prototype ? 0.01 : 0.05;
};

/** How long after the page's clock the sound leaves the speaker: little with a cable, a quarter of a second with some wireless ones. */
export const outputDelay = (ctx: AudioContext | null): number => ctx?.outputLatency || ctx?.baseLatency || 0;

/** Sound that is cut fades out first, as long as the Core's fade at 48 kHz. */
export const CUT_SECONDS = 0.003;
/** By then a cut has been heard to its end, also in the browser whose clock is furthest behind. */
export const CUT_DONE_SECONDS = 0.1;

/**
 * Fades `node`, whose gain is 1, to silence from the moment the sound's thread hears of it, and keeps it silent. The fade
 * is itself a sound, played into the gain: it needs no clock. Stop what is returned once nothing plays into `node`.
 */
export function cutOut(ctx: BaseAudioContext, { gain }: GainNode): AudioBufferSourceNode {
  const frames = Math.ceil(CUT_SECONDS * ctx.sampleRate);
  const buffer = ctx.createBuffer(1, 2 * frames, ctx.sampleRate);
  buffer.getChannelData(0).forEach((_, i, samples) => { samples[i] = -Math.min(1, (i + 1) / frames); });
  const fade = ctx.createBufferSource();
  fade.buffer = buffer;
  fade.loop = true;
  fade.loopStart = frames / ctx.sampleRate;
  fade.loopEnd = buffer.duration;
  fade.connect(gain);
  fade.start();
  return fade;
}
