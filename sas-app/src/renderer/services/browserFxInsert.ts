// The effects on one path of the mix, between its source and its fader. `input` stays; behind it stands one chain, and for
// the time of a change two, each with its own end. A path that sounds is never cut: it is faded out first. The sound's own
// thread does not wait for the page, so a cut and the connection that takes its place can be a silent moment apart.
import { clockLag } from './browserFade';
import { buildFxGroup, type MasterFxAudioNodeGroup } from './browserMasterFxAudio';
import { playedPanelFx, type PanelFx } from './browserPanelFx';

type Out = { connect(dest: unknown): unknown };
/** `key` is what the nodes were built from. */
/** Without effects `head` and `fade` are one node: every track has such a chain, and each node costs time. */
type Chain = { key: string; head: GainNode; fade: GainNode; delay: DelayNode | null; groups: MasterFxAudioNodeGroup[] };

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
  private chain: Chain | null = null;
  /** The chains that are heard: the one in use, and those that fade out. */
  private readonly heard = new Set<Chain>();
  private closed = false;
  private to: AudioNode | null = null;
  private builtAt = -Infinity;
  private later: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ctx: BaseAudioContext) {
    this.input = ctx.createGain();
  }

  /** Where the sound goes next. A track's next node is replaced when its voice is. */
  routeTo(node: AudioNode): void {
    if (this.to === node) return;
    for (const { fade } of this.heard) {
      if (this.to) fade.disconnect();
      fade.connect(node);
    }
    this.to = node;
  }

  /** The effects, and how long this path waits for a slower one beside it. */
  set(fx: readonly PanelFx[], wait: number): void {
    clearTimeout(this.later);
    const due = this.builtAt + REBUILD_MS - Date.now();
    if (due > 0) this.later = setTimeout(() => this.build(fx, wait), due);
    else this.build(fx, wait);
  }

  private build(all: readonly PanelFx[], wait: number): void {
    const { ctx } = this;
    if (this.closed) return;
    // An effect of a newer version makes no node: switching or moving it changes nothing in the sound's path.
    const fx = playedPanelFx(all);
    const key = JSON.stringify([fx, wait]);
    const old = this.chain;
    if (old?.key === key) return;
    if (old) this.builtAt = Date.now();
    const fade = ctx.createGain();
    if (old) fade.gain.value = 0;
    const head = fx.length || wait > 0 ? ctx.createGain() : fade;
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
    if (head !== fade) last.connect(fade);
    if (this.to) fade.connect(this.to);
    this.input.connect(head);
    this.chain = { key, head, fade, delay, groups };
    this.heard.add(this.chain);
    if (!old) return;
    const now = ctx.currentTime + clockLag(ctx);
    const from = old.fade.gain.value;
    fade.gain.setValueAtTime(0, now);
    fade.gain.linearRampToValueAtTime(1, now + FADE_SECONDS);
    old.fade.gain.cancelScheduledValues(now);
    old.fade.gain.setValueAtTime(from, now);
    old.fade.gain.linearRampToValueAtTime(0, now + FADE_SECONDS);
    setTimeout(() => {
      if (this.closed) return;
      this.input.disconnect(old.head);
      this.closeChain(old);
    }, FADE_SECONDS * 1000 + 100);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.later);
    this.input.disconnect();
    for (const chain of this.heard) this.closeChain(chain);
  }

  private closeChain(chain: Chain): void {
    this.heard.delete(chain);
    for (const group of chain.groups) for (const node of group.nodes) node.disconnect();
    for (const node of [chain.head, chain.delay, chain.fade]) node?.disconnect();
  }
}
