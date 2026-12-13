/**
 * EventStream — the process's ONE ordered event stream (chat-to-DAW M0, S-387; design D invariant 3).
 *
 * Every domain event gets a `seq` here (stamped by `DomainEventBus.emit`), and every frame the HTTP door sends on
 * `/api/v1/events/stream` is recorded with its seq in a bounded replay ring. A client that reconnects with
 * `Last-Event-ID: <streamId>:<seq>` (or `?since=`) gets every frame it missed, or an explicit `replay-gap` when the
 * ring no longer holds them or the app restarted (a new `streamId`). The seq is per boot; the DURABLE record is the
 * intent log (`session_intents`), which the stream's events point at through `intentId`.
 *
 * Presence streams (meters, playhead advance) are live-only: they carry no seq and are never recorded, because view
 * and listening state is presence, never log (design D invariant 6).
 */
import * as crypto from 'crypto';

export interface StreamFrame {
  seq: number;
  /** SSE event name (`domainEvent`, `mutation`, `jobProgress`, an engine event name, …). */
  channel: string;
  data: unknown;
}

export interface ReplayResult {
  frames: StreamFrame[];
  /** Set when frames the client asked for are gone: the ring evicted them, or the stream is a new boot. */
  gap?: { reason: 'evicted' | 'restarted' | 'ahead'; requested: string; oldestSeq: number | null; streamId: string };
}

/** Engine broadcasts that are meter / playhead streams (~15 Hz): presence, so live-only, never journaled. */
export const LIVE_ONLY_CHANNELS: ReadonlySet<string> = new Set(['sceneLevels', 'panelBusLevels', 'transportAdvancing']);

/** Ring capacity in frames. A structural bound (memory), overridable for diagnostics. */
const DEFAULT_CAPACITY = 5000;

export class EventStream {
  private static instance: EventStream | null = null;

  readonly streamId: string;
  private seq = 0;
  private readonly capacity: number;
  private ring: StreamFrame[] = [];
  /** Seq of the newest frame the ring has evicted (0 = none). A client behind it has lost frames. */
  private evictedThroughSeq = 0;

  constructor(opts: { streamId?: string; capacity?: number } = {}) {
    this.streamId = opts.streamId ?? crypto.randomBytes(6).toString('hex');
    const envCap = Number(process.env.SAS_EVENT_REPLAY_CAPACITY);
    this.capacity = opts.capacity ?? (Number.isInteger(envCap) && envCap > 0 ? envCap : DEFAULT_CAPACITY);
  }

  static getInstance(): EventStream {
    if (!EventStream.instance) EventStream.instance = new EventStream();
    return EventStream.instance;
  }

  /** Test seam: a fresh stream (new streamId, seq 0). */
  static resetForTests(opts?: { streamId?: string; capacity?: number }): EventStream {
    EventStream.instance = new EventStream(opts);
    return EventStream.instance;
  }

  /** Allocate the next seq. */
  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  /** The last seq allocated (0 before any). */
  currentSeq(): number {
    return this.seq;
  }

  /** The SSE frame id for a seq. */
  frameId(seq: number): string {
    return `${this.streamId}:${seq}`;
  }

  /**
   * Record a frame for replay. `seq` is the frame's existing seq (a domain event already stamped by the bus);
   * otherwise one is allocated. Returns undefined for live-only channels (no id, no record).
   */
  record(channel: string, data: unknown, seq?: number): StreamFrame | undefined {
    if (LIVE_ONLY_CHANNELS.has(channel)) return undefined;
    const frame: StreamFrame = { seq: seq ?? this.nextSeq(), channel, data };
    this.ring.push(frame);
    if (this.ring.length > this.capacity) {
      const dropped = this.ring.splice(0, this.ring.length - this.capacity);
      this.evictedThroughSeq = dropped[dropped.length - 1].seq;
    }
    return frame;
  }

  /**
   * Frames after a position. `position` is a frame id (`<streamId>:<seq>`) or a bare seq (this stream assumed).
   * Unparseable positions replay nothing and report no gap (the caller asked for nothing meaningful).
   */
  since(position: string): ReplayResult {
    const parsed = EventStream.parsePosition(position);
    if (!parsed) return { frames: [] };
    const oldestSeq = this.ring.length > 0 ? this.ring[0].seq : null;
    if (parsed.streamId !== undefined && parsed.streamId !== this.streamId) {
      return { frames: [...this.ring], gap: { reason: 'restarted', requested: position, oldestSeq, streamId: this.streamId } };
    }
    if (parsed.seq > this.seq) {
      return { frames: [], gap: { reason: 'ahead', requested: position, oldestSeq, streamId: this.streamId } };
    }
    const frames = this.ring.filter((f) => f.seq > parsed.seq);
    // Lost only if the ring evicted a frame the client had not seen (seq holes from live-only frames are not losses).
    return parsed.seq < this.evictedThroughSeq
      ? { frames, gap: { reason: 'evicted', requested: position, oldestSeq, streamId: this.streamId } }
      : { frames };
  }

  static parsePosition(position: string): { streamId?: string; seq: number } | undefined {
    const trimmed = position.trim();
    const m = /^(?:([A-Za-z0-9_-]+):)?(\d+)$/.exec(trimmed);
    if (!m) return undefined;
    const seq = Number(m[2]);
    if (!Number.isSafeInteger(seq)) return undefined;
    return m[1] ? { streamId: m[1], seq } : { seq };
  }
}
