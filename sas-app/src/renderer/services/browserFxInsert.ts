// The effects on one path of the mix, between its source and its fader. The two ends stay; what is between them changes.
import { clockLag } from './browserFade';
import { buildFxGroup, type MasterFxAudioNodeGroup } from './browserMasterFxAudio';
import type { PanelFx } from './browserPanelFx';

type Out = { connect(dest: unknown): unknown };
/** `key` is what the nodes were built from. */
/** A path without effects is a wire from end to end, `head` null: every track has one, and each node costs time. */
type Chain = { key: string; head: GainNode | null; fade: GainNode; delay: DelayNode | null; groups: MasterFxAudioNodeGroup[] };

/** An edited chain fades in as the old one fades out, so a change while playing does not click. */
const FADE_SECONDS = 0.02;
/** A knob sends a value for every pixel; the chain is rebuilt at most this often, and always for the last value. */
const REBUILD_MS = 50;

/** A track's playing voice, its frozen stem, or a note heard as it is drawn. */
export type TrackSound = 'live' | 'frozen' | 'drawn';
/** Finds a track's insert; each of its sounds has its own. */
export type TrackInsertOf = (trackId: string, source: TrackSound) => BrowserFxInsert | null;

export class BrowserFxInsert {
  readonly input: GainNode;
  readonly output: GainNode;
  private chain: Chain | null = null;
  private closed = false;
  private to: AudioNode | null = null;
  private builtAt = -Infinity;
  private later: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
  }

  /** Where the sound goes next. A track's next node is replaced when its voice is. */
  routeTo(node: AudioNode): void {
    if (this.to === node) return;
    if (this.to) this.output.disconnect();
    this.output.connect(node);
    this.to = node;
  }

  /** The effects, and how long this path waits for a slower one beside it. */
  set(fx: readonly PanelFx[], wait: number): void {
    clearTimeout(this.later);
    const due = this.builtAt + REBUILD_MS - Date.now();
    if (due > 0) this.later = setTimeout(() => this.build(fx, wait), due);
    else this.build(fx, wait);
  }

  private build(fx: readonly PanelFx[], wait: number): void {
    const { ctx } = this;
    if (this.closed) return;
    const key = JSON.stringify([fx, wait]);
    const old = this.chain;
    if (old?.key === key) return;
    if (!old && !fx.length && !(wait > 0)) {
      this.input.connect(this.output);
      this.chain = { key, head: null, fade: this.output, delay: null, groups: [] };
      return;
    }
    if (old) this.builtAt = Date.now();
    if (old && !old.head) {
      // The wire gets a node to fade out with. All of it takes place between two blocks of sound.
      old.head = old.fade = ctx.createGain();
      this.input.connect(old.head);
      old.fade.connect(this.output);
      this.input.disconnect(this.output);
    }
    const head = ctx.createGain();
    const fade = ctx.createGain();
    const groups = fx.map((one) => buildFxGroup(ctx, { id: one.pluginId, enabled: one.enabled, params: one.params }))
      .filter((group): group is MasterFxAudioNodeGroup => group !== null);
    const delay = wait > 0 ? ctx.createDelay(1) : null;
    let last: Out = head as Out;
    for (const group of groups) {
      last.connect(group.input);
      last = group.output;
    }
    if (delay) {
      delay.delayTime.value = wait;
      last.connect(delay);
      last = delay as Out;
    }
    last.connect(fade);
    fade.connect(this.output);
    this.input.connect(head);
    this.chain = { key, head, fade, delay, groups };
    if (!old) return;
    const now = ctx.currentTime + clockLag(ctx);
    const from = old.fade.gain.value;
    fade.gain.value = 0;
    fade.gain.setValueAtTime(0, now);
    fade.gain.linearRampToValueAtTime(1, now + FADE_SECONDS);
    old.fade.gain.cancelScheduledValues(now);
    old.fade.gain.setValueAtTime(from, now);
    old.fade.gain.linearRampToValueAtTime(0, now + FADE_SECONDS);
    setTimeout(() => {
      if (!this.closed && old.head) this.input.disconnect(old.head);
      this.closeChain(old);
    }, FADE_SECONDS * 1000 + 100);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.later);
    this.input.disconnect();
    if (this.chain) this.closeChain(this.chain);
    this.output.disconnect();
  }

  private closeChain(chain: Chain): void {
    for (const group of chain.groups) for (const node of group.nodes) node.disconnect();
    if (!chain.head) return;
    for (const node of [chain.head, chain.delay, chain.fade]) node?.disconnect();
  }
}
