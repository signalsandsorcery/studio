// The effects on one path of the mix, between its source and its fader. `input` stays; behind it stands one chain, and for
// the time of a change two, each with its own end. A path that sounds is never cut: it is faded out first. The sound's own
// thread does not wait for the page, so a cut and the connection that takes its place can be a silent moment apart.
//
// Delay, chorus, filter, drive and tremolo are played by the rack (browserFxRack.ts). A node of the rack stays while
// knobs turn and while the effects around it change: built anew, a delay would lose its repeats at every turn.
import { clockLag } from './browserFade';
import { fxHeard, fxRackNode, fxRackReady, loadFxRack, tellFxMissing } from './browserFxRack';
import { buildFxGroup, type MasterFxAudioNodeGroup } from './browserMasterFxAudio';
import { playedPanelFx, toRackFx, type PanelFx, type RackFx } from './browserPanelFx';

type Out = { connect(dest: unknown): unknown };
/**
 * `key` is what the nodes were built from. Without effects `head` and `fade` are one node: every track has such a
 * chain, and each node costs time. `staged` is there instead of `groups` and `delay` when the rack plays in the chain.
 * `lacks` says that the rack's effects are left out because their program is not here yet, and `at` when it was built.
 */
type Chain = {
  key: string; head: GainNode; fade: GainNode; delay: DelayNode | null; groups: MasterFxAudioNodeGroup[];
  staged: Staged | null; lacks: boolean; at: number;
};

/** A chain cut where the rack plays: runs of Web Audio's effects, one more than there are stretches of the rack's. */
type Stages = { runs: PanelFx[][]; racks: RackFx[][] };
function stages(fx: readonly PanelFx[]): Stages {
  const cut: Stages = { runs: [[]], racks: [] };
  let inRack = false;
  for (const one of fx) {
    const rack = toRackFx(one);
    if (rack && !inRack) {
      cut.racks.push([]);
      cut.runs.push([]);
    }
    if (rack) cut.racks[cut.racks.length - 1].push(rack);
    else cut.runs[cut.runs.length - 1].push(one);
    inRack = rack !== null;
  }
  return cut;
}
/** Two chains of one shape have the same effects of the rack in the same stretches: its nodes can stay. */
const shapeOf = (cut: Stages): string => JSON.stringify(cut.racks.map((rack) => rack.map(({ kind }) => kind)));

/**
 * The inside of a chain in which the rack plays: a run of Web Audio's effects, a node of the rack, a run, and so on.
 * A turned knob of the rack is a message to its node. A change in a run is that run's own, with its own fade.
 */
class Staged {
  private readonly runs: BrowserFxInsert[];
  private readonly racks: AudioWorkletNode[];
  private sent: string[];

  constructor(ctx: BaseAudioContext, readonly shape: string, cut: Stages, wait: number) {
    this.runs = cut.runs.map(() => new BrowserFxInsert(ctx));
    this.racks = cut.racks.map((fx) => fxRackNode(ctx, fx));
    this.sent = cut.racks.map((fx) => JSON.stringify(fx));
    this.racks.forEach((rack, i) => {
      this.runs[i].routeTo(rack);
      rack.connect(this.runs[i + 1].input);
    });
    this.setRuns(cut, wait);
  }

  get input(): GainNode { return this.runs[0].input; }

  routeTo(node: AudioNode): void { this.runs[this.runs.length - 1].routeTo(node); }

  /** The same shape with other values. The wait is the last run's: it is the end of the chain. */
  set(cut: Stages, wait: number): void {
    this.setRuns(cut, wait);
    cut.racks.forEach((fx, i) => {
      const now = JSON.stringify(fx);
      if (now === this.sent[i]) return;
      this.sent[i] = now;
      this.racks[i].port.postMessage({ fx });
    });
  }

  private setRuns(cut: Stages, wait: number): void {
    this.runs.forEach((run, i) => run.set(cut.runs[i], i === this.runs.length - 1 ? wait : 0));
  }

  close(): void {
    for (const run of this.runs) run.close();
    for (const rack of this.racks) {
      rack.port.postMessage({ close: true });
      rack.disconnect();
    }
  }
}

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
  /** What was asked for last: built again when the rack's program has come. */
  private asked: [readonly PanelFx[], number] = [[], 0];
  private awaited = false;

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

  /** The rack's program is asked for; when it has come, the chain is built with what was left out. */
  private awaitRack(): void {
    if (this.awaited) return;
    this.awaited = true;
    loadFxRack(this.ctx).then(() => {
      this.awaited = false;
      fxHeard();
      this.build(...this.asked);
    }, () => {
      this.awaited = false;
      if (!this.closed) tellFxMissing();
    });
  }

  private build(all: readonly PanelFx[], wait: number): void {
    const { ctx } = this;
    if (this.closed) return;
    this.asked = [all, wait];
    // Only what this version has is played. What the rack plays waits for the rack's program.
    const known = playedPanelFx(all);
    const lacks = !fxRackReady(ctx) && known.some((one) => toRackFx(one) !== null);
    if (lacks) this.awaitRack();
    const fx = lacks ? known.filter((one) => toRackFx(one) === null) : known;
    const key = JSON.stringify([fx, wait]);
    const old = this.chain;
    if (old?.key === key) return;
    const cut = stages(fx);
    const shape = shapeOf(cut);
    if (old?.staged?.shape === shape) {
      old.staged.set(cut, wait);
      old.key = key;
      return;
    }
    // A chain that was built without the rack's effects and has not played a sample yet is replaced at once: a mix
    // that is made into a file starts with all its effects, and not with a fade into them.
    const unheard = old !== null && old.lacks && ctx.currentTime === old.at;
    const fades = old !== null && !unheard;
    if (fades) this.builtAt = Date.now();
    const fade = ctx.createGain();
    if (fades) fade.gain.value = 0;
    const head = fx.length || wait > 0 ? ctx.createGain() : fade;
    const staged = cut.racks.length ? new Staged(ctx, shape, cut, wait) : null;
    const groups = staged ? [] : fx.map((one) => buildFxGroup(ctx, { id: one.pluginId, enabled: one.enabled, params: one.params }))
      .filter((group): group is MasterFxAudioNodeGroup => group !== null);
    const delay = !staged && wait > 0 ? ctx.createDelay(1) : null;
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
    if (staged) {
      head.connect(staged.input);
      staged.routeTo(fade);
    } else if (head !== fade) last.connect(fade);
    if (this.to) fade.connect(this.to);
    this.input.connect(head);
    this.chain = { key, head, fade, delay, groups, staged, lacks, at: ctx.currentTime };
    this.heard.add(this.chain);
    if (old && unheard) {
      this.input.disconnect(old.head);
      this.closeChain(old);
    }
    if (!old || unheard) return;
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
    chain.staged?.close();
    for (const node of [chain.head, chain.delay, chain.fade]) node?.disconnect();
  }
}
