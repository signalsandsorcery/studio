// Runs the loop tempo detection and the time stretch away from the page. The page sends the compiled module once,
// then one call at a time: { id, call: 'bpm' | 'stretch', samples: Float32Array, channels, rate, speed }.
'use strict';

let api;

function run(message) {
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
    self.postMessage({ id: data.id, ...result }, result.stretched ? [result.stretched.buffer] : []);
  } catch (error) {
    self.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
    // A trap leaves the module's memory in an unknown state: the page starts a new worker.
    if (error instanceof WebAssembly.RuntimeError) self.close();
  }
};
