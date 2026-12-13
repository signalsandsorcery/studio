export type ReplyRead =
  | { kind: 'reply'; msg: { result?: unknown; error?: { message?: unknown; code?: unknown; data?: unknown } } }
  | { kind: 'error'; error: string };

/**
 * #568: the reply to request `id` among the lines a fresh socket receives. The core sends its `event.*` notifications
 * (no `id`) to every connected client, a fresh one included, so the first line may be an event, not the reply: an
 * event taken as the reply read as "no result" (the identity check refused a live core; a ping read it as dead).
 * Notifications, and any reply to another id, are skipped. `push` returns the reply, an error (too large,
 * unparseable), or null (not yet).
 */
export class ReplyReader {
  private buffer = '';

  constructor(private readonly id: number, private readonly maxBytes: number = 1024 * 1024) {}

  push(data: string): ReplyRead | null {
    this.buffer += data;
    if (this.buffer.length > this.maxBytes) return { kind: 'error', error: `reply larger than ${this.maxBytes} bytes` };
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) return null;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return { kind: 'error', error: 'unparseable reply' };
      }
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) continue;
      const m = msg as { id?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown; data?: unknown } };
      if (m.id !== this.id) continue; // a notification (no id) or another request's reply
      return { kind: 'reply', msg: m };
    }
  }
}
