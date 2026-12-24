/**
 * Makes the sound of one track, with an engine of its own: the same clip transport, sampler and synth as the live ones, and no
 * clock. A worker runs this file, several of them at once. Where the browser refuses a worker, the page imports it and does the
 * same itself.
 */
const BLOCK = 128;
/** A sound that stays under this for as long is over. */
const RING_FLOOR = 1e-5;
const RING_REST_SECONDS = 0.1;

/**
 * Writes the track into `left` and `right`, which have room for `frames` and for the longest ring after it, with anything in
 * them. A synth has one channel, and `right` stays as it is. Returns how many frames are its sound: `frames`, or more when its
 * last notes ring on.
 */
export function renderTrack(module, { rate, bpm, bar, frames, loopBeats, notes, synth, drums, zones }, left, right) {
  const api = new WebAssembly.Instance(module).exports;
  const { memory } = api;
  if (!(memory instanceof WebAssembly.Memory)) throw Error('The audio engine did not start. Reload the page, then try again.');
  const call = (name, ...args) => {
    const result = api[name]?.(...args);
    if (typeof result !== 'number' || !result) throw Error('The track could not be frozen. Try again.');
    return result;
  };
  call('transport_init', rate, Number(!!synth), Number(drums));
  let ptr;
  if (synth) {
    const wave = ['sine', 'triangle', 'sawtooth', 'square'];
    const filter = ['lowpass', 'bandpass', 'highpass'];
    ptr = call('synth_init', rate, wave.indexOf(synth.osc1Type), wave.indexOf(synth.osc2Type),
      synth.osc2DetuneCents, synth.osc2OctaveOffset, synth.osc2Mix, filter.indexOf(synth.filterType),
      synth.filterFreqHz, synth.filterQ, synth.filterEnvAmountHz, synth.attack, synth.decay, synth.sustain,
      synth.release, synth.gain, synth.vibratoHz ?? 0, synth.vibratoDepthCents ?? 0);
  } else {
    call('init', rate, Number(drums));
    for (const { low, root, high, bytes } of zones) {
      const address = call('input', bytes.byteLength);
      new Uint8Array(memory.buffer, address, bytes.byteLength).set(new Uint8Array(bytes));
      call('add_zone', low, root, high);
    }
    ptr = call('render');
  }
  call('transport_plan', bpm, bar, loopBeats);
  for (const n of notes) call('transport_note', n.pitch, n.velocity, n.startBeat, n.durationBeats);
  call('transport_finalize');
  call('transport_start', 0, 0);

  const rest = Math.max(1, RING_REST_SECONDS * rate);
  let heard = frames;
  const pcm = new Float32Array(memory.buffer, ptr, synth ? BLOCK : 2 * BLOCK);
  for (let frame = 0; frame < left.length && frame - heard < rest; frame += BLOCK) {
    call('transport_process', frame);
    if (synth) call('synth_render', frame);
    else call('render');
    const count = Math.min(BLOCK, left.length - frame);
    left.set(pcm.subarray(0, count), frame);
    if (!synth) right.set(pcm.subarray(BLOCK, BLOCK + count), frame);
    if (frame + count > frames && pcm.some((value) => Math.abs(value) > RING_FLOOR)) heard = frame + count;
  }
  return heard;
}

// In a worker: the engine's module first, then one track after another. The room for its sound comes with it and goes back.
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let module;
  self.onmessage = ({ data }) => {
    if (data.module) {
      module = data.module;
      return;
    }
    const { job, left, right, size } = data;
    let answer;
    try {
      answer = { heard: renderTrack(module, job, left.subarray(0, size), right.subarray(0, size)) };
    } catch (error) {
      answer = { failed: error instanceof Error ? error.message : String(error) };
    }
    self.postMessage({ ...answer, left, right }, [left.buffer, right.buffer]);
  };
  self.postMessage({ ready: true });
}
