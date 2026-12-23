/**
 * Whether the sound is made as fast as it is played. Each block is timed where it is made: over the last seconds the computer's clock
 * and the sound's must go equally fast. A page that is busy does not count, only sound that comes too late.
 */
const SLOT_MS = 250;
/** Behind, or in time again, for this long before it is told. */
const SLOTS = 8;
const BEHIND = 0.97;
const IN_TIME = 0.99;
/** One hitch, as when a scene starts, is late in one or two slots; too much sound is late again and again. */
const LATE_SLOTS = 3;
/** A longer stop is no load: the computer slept, or the browser held the sound. */
const PAUSE_MS = 500;

registerProcessor('sas-load-watch', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.behind = false;
    this.begin(Date.now());
  }

  begin(now) {
    this.last = this.from = now;
    this.frames = 0;
    this.slots = [];
  }

  process() {
    const now = Date.now();
    if (now < this.last || now - this.last > PAUSE_MS) this.begin(now);
    this.last = now;
    this.frames += 128;
    const passed = now - this.from;
    if (passed < SLOT_MS) return true;
    this.slots.push([passed, (this.frames / sampleRate) * 1000]);
    this.from = now;
    this.frames = 0;
    if (this.slots.length <= SLOTS) return true;
    this.slots.shift();
    const [wall, made] = this.slots.reduce(([a, b], [c, d]) => [a + c, b + d], [0, 0]);
    const again = this.behind || this.slots.filter(([a, b]) => b / a < BEHIND).length >= LATE_SLOTS;
    const behind = again && made / wall < (this.behind ? IN_TIME : BEHIND);
    // While it is behind it says so again and again: whether that is shown is the page's to decide each time.
    if (behind || this.behind) this.port.postMessage(behind);
    this.behind = behind;
    return true;
  }
});
