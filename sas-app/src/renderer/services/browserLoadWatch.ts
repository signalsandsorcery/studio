// Says when this computer cannot make the sound as fast as it is played (public/load-watch/worklet.js counts).
import { LOAD_WATCH_WORKLET } from './browserWorklets';

export const LOAD_EVENT = 'sas:cannot-keep-up';
const ONCE_WITHIN_MS = 60_000;
/** Long enough to read it, also when it is over at once. */
const READ_MS = 5000;

let shown = false;
export const cannotKeepUp = (): boolean => shown;

let renders = 0;
/** Makes sound for a file or a frozen track. It takes what the computer has, so playing may fall behind meanwhile. */
export async function renderOffline(ctx: OfflineAudioContext): Promise<AudioBuffer> {
  renders += 1;
  try {
    return await ctx.startRendering();
  } finally {
    renders -= 1;
  }
}

export class LoadWatch {
  private since = -Infinity;
  private later: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly playing: () => boolean) {}

  /** Watch this context from its start: once a computer is behind, nothing new gets into its sound any more. */
  async attach(ctx: AudioContext): Promise<void> {
    if (!ctx.audioWorklet) return;
    await ctx.audioWorklet.addModule(LOAD_WATCH_WORKLET);
    const node = new AudioWorkletNode(ctx, 'sas-load-watch', { numberOfInputs: 0 });
    node.port.onmessage = ({ data }: MessageEvent<boolean>) => this.hear(data);
    node.connect(ctx.destination); // it stays silent, and would not run without a way out
  }

  hear(behind: boolean, now = Date.now()): void {
    const show = behind && this.playing() && renders === 0 && (shown || now - this.since >= ONCE_WITHIN_MS);
    clearTimeout(this.later);
    if (show === shown) return;
    const left = this.since + READ_MS - now;
    if (!show && left > 0 && this.playing()) {
      this.later = setTimeout(() => this.hear(false), left);
      return;
    }
    if (show) this.since = now;
    shown = show;
    window.dispatchEvent(new Event(LOAD_EVENT));
  }
}
