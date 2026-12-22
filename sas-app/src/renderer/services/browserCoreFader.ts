// The Core track fader, reproduced in Web Audio so both hosts mix by one rule (#682, D-1007).
// Reference: sas-engine-core 5043472e crates/core/src/dsp.rs (pan_intent L96-104, gains_from_pos_and_pan
// Linear, Smoothed + fader_ramp_steps) and crates/compile/src/lib.rs L1988 (tracks use the Linear law).
// Frozen vectors: __tests__/fixtures/mixer-vectors.json.
//
// - Pan is a balance, not a re-pan: L = g - p*g, R = g + p*g. Each channel is scaled by its own gain, so
//   hard right drops the left content and doubles the right, as Core does. StereoPannerNode folded the left
//   content into the right instead, and cancelled anti-phase material to silence.
// - |pan| <= 0.005 snaps to 0 (Core's setPan intent).
// - Volume and pan changes ramp linearly over floor(0.05 * sampleRate) samples, from the value playing now.
// - Mute and solo are a step, as in Core, where an unheard track is simply not summed. They act on a gate AFTER
//   the fader, so the fader keeps moving while muted and `tap` is Core's meter point: post-fader, pre-mute
//   (compile/src/lib.rs L1965-2019: track fader -> Meter -> heard ? sum : nothing).

export const FADER_RAMP_SECONDS = 0.05;
const PAN_SNAP = 0.005;

export function corePanIntent(pan: number | undefined): number {
  if (pan === undefined || !Number.isFinite(pan)) return 0;
  const p = Math.fround(pan);
  return p >= -PAN_SNAP && p <= PAN_SNAP ? 0 : Math.min(1, Math.max(-1, p));
}

export function corePanGains(gain: number, pan: number): [number, number] {
  const g = Math.fround(gain);
  const pv = Math.fround(pan * g);
  return [Math.fround(g - pv), Math.fround(g + pv)];
}

export function faderRampSeconds(sampleRate: number): number {
  return Math.floor(sampleRate * FADER_RAMP_SECONDS) / sampleRate;
}

export type CoreFader = {
  input: GainNode;
  left: GainNode;
  right: GainNode;
  // Post-fader, pre-mute: where Core meters a track.
  tap: AudioNode;
  gate: GainNode;
  output: AudioNode;
  nodes: AudioNode[];
  // The last targets, as Core's Smoothed keeps them: an equal target leaves a running ramp alone.
  heard: boolean;
  targetL: number;
  targetR: number;
};

export function createCoreFader(ctx: BaseAudioContext): CoreFader {
  // A mono source is up-mixed to dual mono first, so its right channel is not silent.
  const input = ctx.createGain();
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2);
  const left = ctx.createGain();
  const right = ctx.createGain();
  const merge = ctx.createChannelMerger(2);
  input.connect(split);
  split.connect(left, 0);
  split.connect(right, 1);
  left.connect(merge, 0, 0);
  right.connect(merge, 0, 1);
  const gate = ctx.createGain();
  merge.connect(gate);
  return {
    input, left, right, tap: merge, gate, output: gate, nodes: [input, split, left, right, merge, gate],
    heard: true, targetL: 1, targetR: 1,
  };
}

export function disconnectCoreFader(fader: CoreFader): void {
  for (const node of fader.nodes) node.disconnect();
}

function rampTo(param: AudioParam, target: number, now: number, ramp: number): void {
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(now);
  } else {
    const current = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(current, now);
  }
  param.linearRampToValueAtTime(target, now + ramp);
}

/** Move one gain as the Core's fader moves: a straight ramp from the value playing now. */
export function rampGain(ctx: BaseAudioContext, param: AudioParam, target: number): void {
  rampTo(param, Math.fround(target), ctx.currentTime, faderRampSeconds(ctx.sampleRate));
}

function stepTo(param: AudioParam, target: number, now: number): void {
  param.cancelScheduledValues(now);
  param.setValueAtTime(target, now);
}

// `immediate` is for a fader that has just been created: it starts at its value, with no ramp from unity.
export function setCoreFader(
  ctx: BaseAudioContext, fader: CoreFader, volume: number, pan: number | undefined, heard: boolean,
  immediate = false,
): void {
  const [l, r] = corePanGains(volume, corePanIntent(pan));
  const now = ctx.currentTime;
  if (immediate) {
    stepTo(fader.left.gain, l, now);
    stepTo(fader.right.gain, r, now);
  } else if (l !== fader.targetL || r !== fader.targetR) {
    const ramp = faderRampSeconds(ctx.sampleRate);
    rampTo(fader.left.gain, l, now, ramp);
    rampTo(fader.right.gain, r, now, ramp);
  }
  fader.targetL = l;
  fader.targetR = r;
  if (immediate || heard !== fader.heard) stepTo(fader.gate.gain, heard ? 1 : 0, now);
  fader.heard = heard;
}
