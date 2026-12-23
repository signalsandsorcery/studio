/**
 * Streams one microphone channel to the page as 16-bit blocks, each with the frame of the context's clock it began on.
 * The page cuts takes from these, so a cut can fall on any frame, also one that has already passed.
 */
const BLOCK = 1024;

class MicrophoneTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(BLOCK);
    this.used = 0;
    this.first = 0;
    this.peak = 0;
    this.open = true;
    this.port.onmessage = () => {
      this.send();
      this.open = false;
      this.port.postMessage({ end: true });
    };
  }

  send() {
    if (this.used === 0) return;
    const samples = this.samples.slice(0, this.used);
    this.port.postMessage({ frame: this.first, samples, peak: this.peak }, [samples.buffer]);
    this.used = 0;
    this.peak = 0;
  }

  process(inputs) {
    if (!this.open) return false;
    const channel = inputs[0] && inputs[0][0];
    const frames = channel ? channel.length : 128;
    if (this.used + frames > BLOCK) this.send();
    if (this.used === 0) this.first = currentFrame;
    for (let i = 0; i < frames; i++) {
      // A microphone that gives nothing for a moment is silence: the frames after it must keep their place.
      const value = channel ? channel[i] : 0;
      const size = Math.abs(value);
      if (size > this.peak) this.peak = size;
      this.samples[this.used + i] = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
    }
    this.used += frames;
    return true;
  }
}

registerProcessor('microphone-tap', MicrophoneTap);
