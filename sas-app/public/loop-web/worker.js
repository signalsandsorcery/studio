// Runs the loop tempo detection and the time stretch away from the page. The page sends the compiled module once,
// then one call at a time: { id, call: 'bpm' | 'stretch', samples: Float32Array, channels, rate, speed }
// or { id, call: 'read', file: Uint8Array }.
'use strict';

let api;

// The samples of a WAV or AIFF file, or nothing when it is not one this reads.
function read(file) {
  const floats = Math.ceil(file.length / 4);
  const block = api.loop_alloc(floats);
  let out;
  try {
    new Uint8Array(api.memory.buffer, block, file.length).set(file);
    out = api.loop_read(block, file.length);
  } finally {
    api.loop_free(block, floats);
  }
  if (!out) return {};
  const length = api.loop_read_samples();
  const samples = new Float32Array(api.memory.buffer, out, length).slice();
  api.loop_free(out, length);
  return { samples, channels: api.loop_read_channels(), rate: api.loop_read_rate() };
}

function run(message) {
  if (message.call === 'read') return read(message.file);
  const { samples, channels, rate, speed } = message;
  const block = api.loop_alloc(samples.length);
  try {
    new Float32Array(api.memory.buffer, block, samples.length).set(samples);
    if (message.call === 'bpm') return { bpm: api.loop_bpm(block, samples.length, channels, rate) };
    const out = api.loop_stretch(block, samples.length, channels, rate, speed);
    if (!out) throw Error(`a loop cannot be stretched to ${speed.toFixed(2)} times its tempo`);
    const length = api.loop_stretched_samples();
    const stretched = new Float32Array(api.memory.buffer, out, length).slice();
    api.loop_free(out, length);
    return { stretched };
  } finally {
    api.loop_free(block, samples.length);
  }
}

self.onmessage = ({ data }) => {
  if (data.module) {
    api = new WebAssembly.Instance(data.module).exports;
    return;
  }
  try {
    const result = run(data);
    const made = result.stretched ?? result.samples;
    self.postMessage({ id: data.id, ...result }, made ? [made.buffer] : []);
  } catch (error) {
    self.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
    // A trap leaves the module's memory in an unknown state: the page starts a new worker.
    if (error instanceof WebAssembly.RuntimeError) self.close();
  }
};
