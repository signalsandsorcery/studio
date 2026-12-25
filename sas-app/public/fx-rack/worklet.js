/**
 * Delay, chorus, filter, drive and tremolo on one path of the mix. The effects are Cantrips' rack, built as WebAssembly
 * from ../../../sas-fx-rack; this file only carries the sound to it and back.
 *
 * One program serves every node of an audio context: each node has a rack of its own in it. The first node brings the
 * program: as a module that the page has compiled, or as its bytes. A node made before that, or after the program failed
 * to start, lets the sound pass as it came.
 *
 * Everything in this file runs on the sound's own thread, and what takes long here can be heard as a gap. So the page
 * compiles the program and this thread only starts it. Bytes are compiled here: that way is for a browser that cannot
 * hand a module over. Starting still takes the program's memory here, 5.6 MB at once, and so does a delay that finds
 * none kept for it: a program's memory can only grow on the thread that runs it.
 *
 * The page says what a node plays: { fx: [{ bypass, values }] } sets the knobs of the effects it was made with, in
 * their order. { close: true } ends the node and gives its rack back.
 *
 * A new node answers once: { ready: true, ms, compiled, grew } or { problem }. `ms` is how long it was made for, on the
 * sound's own thread. `compiled` is how many programs it compiled there: 1 for the node that brought bytes, else 0.
 * `grew` is by how many bytes the program's memory grew meanwhile: a delay that finds no memory kept for it asks the
 * browser for more, and that can take longer than a block.
 */
'use strict';

/** As many frames as the program's two buffers hold (MAX_FRAMES in sas-fx-rack). A longer block goes through in parts. */
const MOST = 1024;
/** The program's functions and memory, once it has started. */
let program = null;
/** One block of each side, in the program's memory. A view is made again only when the memory has grown. */
let left = null;
let right = null;

/** Starts the program from a compiled module or from its bytes. Returns how many programs were compiled for it here. */
function start(from) {
  const whole = from instanceof WebAssembly.Module;
  const { exports } = new WebAssembly.Instance(whole ? from : new WebAssembly.Module(from), {});
  if (!exports.fx_start(sampleRate)) throw new Error(`the effects do not run at ${sampleRate} Hz`);
  program = exports;
  return whole ? 0 : 1;
}

const size = () => (program ? program.memory.buffer.byteLength : 0);

function views(frames) {
  const { buffer } = program.memory;
  if (left && left.buffer === buffer && left.length === frames) return;
  left = new Float32Array(buffer, program.fx_buffer(0), frames);
  right = new Float32Array(buffer, program.fx_buffer(1), frames);
}

class FxRack extends AudioWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super();
    const began = Date.now();
    this.open = true;
    this.rack = 0;
    let problem = '';
    let compiled = 0;
    const before = size();
    const from = processorOptions.module || processorOptions.wasm;
    try {
      if (!program && from) compiled = start(from);
      if (program) this.rack = program.fx_rack_new();
      if (!this.rack) problem = program ? 'there is no room for one more chain of effects' : 'the effects have not been loaded';
    } catch (error) {
      problem = String(error && error.message ? error.message : error);
    }
    const effects = processorOptions.fx || [];
    if (this.rack) {
      // Before the first block every effect and every knob holds at once, with no fade.
      effects.forEach(({ kind }, at) => program.fx_insert(this.rack, at, kind));
      this.set(effects);
    }
    this.port.onmessage = ({ data }) => {
      if (data.fx) this.set(data.fx);
      if (data.close) this.close();
    };
    this.port.postMessage(problem ? { problem } : { ready: true, ms: Date.now() - began, compiled, grew: size() - before });
  }

  set(effects) {
    if (!this.rack) return;
    effects.forEach(({ bypass, values }, at) => {
      program.fx_bypass(this.rack, at, Boolean(bypass));
      values.forEach((value, knob) => program.fx_set(this.rack, at, knob, value));
    });
  }

  close() {
    this.open = false;
    if (this.rack) program.fx_rack_drop(this.rack);
    this.rack = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!this.open) return false;
    const frames = output[0].length;
    if (!this.rack) {
      for (let side = 0; side < output.length; side += 1) if (input[side]) output[side].set(input[side]);
      return true;
    }
    // A block is 128 frames today, and goes through in one piece.
    for (let from = 0; from < frames; from += MOST) this.part(input, output, from, Math.min(MOST, frames - from), frames);
    return true;
  }

  /** `count` frames of a block from frame `from` on, to the rack and back. */
  part(input, output, from, count, frames) {
    const whole = count === frames;
    const piece = (side) => (whole ? side : side.subarray(from, from + count));
    views(count);
    // With nothing connected the rack still runs: a delay's repeats go on after their sound has ended.
    if (input.length) {
      left.set(piece(input[0]));
      right.set(piece(input[1] || input[0]));
    } else {
      left.fill(0);
      right.fill(0);
    }
    program.fx_process(this.rack, count);
    output[0].set(left, from);
    if (output[1]) output[1].set(right, from);
  }
}

registerProcessor('fx-rack', FxRack);
