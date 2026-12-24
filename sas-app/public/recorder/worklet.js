/**
 * Streams one microphone channel to the page as 16-bit blocks, each with the frame of the context's clock it began on.
 * The page cuts takes from these, so a cut can fall on any frame, also one that has already passed.
 */
const BLOCK = 1024;
/** So many blocks in a row may have a frame number that lags behind: see `place`. */
const LAGS_AT_MOST = 8;

class MicrophoneTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(BLOCK);
    this.used = 0;
    this.first = 0;
    this.next = 0;
    this.lagged = 0;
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

  /**
   * The frame this block begins on. When the page changes the audio graph just then, Chrome gives a new block the number
   * of the one before it, and the next number is right again. A number that stays different is the context's own time.
   */
  place(frames) {
    let frame = currentFrame;
    if (this.next > frame && this.lagged < LAGS_AT_MOST) {
      frame = this.next;
      this.lagged += 1;
    } else this.lagged = 0;
    this.next = frame + frames;
    return frame;
  }

  process(inputs) {
    if (!this.open) return false;
    const channel = inputs[0] && inputs[0][0];
    const frames = channel ? channel.length : 128;
    const frame = this.place(frames);
    if (this.used + frames > BLOCK) this.send();
    if (this.used === 0) this.first = frame;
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
