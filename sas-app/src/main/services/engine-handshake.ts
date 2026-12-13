import { captureSmokeLease } from './packaged-smoke-lifecycle';
/**
 * One JSON-RPC request on a fresh socket (S-481): the start path's identity and capability reads, made before the
 * shared client connects (as `waitForReady`'s ping is). Newline-delimited JSON-RPC 2.0, like every engine reply;
 * the reply may span several chunks (`system.methods` lists ~200 names).
 */

import * as net from 'net';
import { freshSocketGate } from './fresh-socket-gate';
import { ReplyReader } from './engine-reply-reader';

export type HandshakeReply = { ok: true; result: unknown } | { ok: false; error: string; code?: number | string };


export function requestOverFreshSocket(
  port: number,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 3000,
  host = '127.0.0.1'
): Promise<HandshakeReply> {
  return new Promise<HandshakeReply>((resolve) => {
    // S-701: the trial allowlist decides before the socket exists (a refusal opens nothing and is never retried).
    const gate = freshSocketGate(port, method, params, 'handshake');
    if (gate.refused) {
      resolve({ ok: false, error: gate.refused.message, code: gate.refused.data.errorCode });
      return;
    }
    let revoke = (): void => undefined;
    const lease = captureSmokeLease(port, () => revoke());
    const socket = new net.Socket();
    const reader = new ReplyReader(1);
    let done = false;
    let written = false;
    const finish = (reply: HandshakeReply): void => {
      lease?.dispose();
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (!written) gate.unsent();
      resolve(reply);
    };
    revoke = (): void => finish({ ok: false, error: 'Packaged smoke socket incarnation revoked' });
    const timer = setTimeout(() => finish({ ok: false, error: `${method}: no reply within ${timeoutMs} ms` }), timeoutMs);

    socket.on('error', (err: Error) => finish({ ok: false, error: `${method}: ${err.message}` }));
    socket.on('close', () => finish({ ok: false, error: `${method}: the engine closed the connection` }));
    socket.on('data', (data: Buffer | string) => {
      try { lease?.(); } catch (error) { finish({ ok: false, error: String(error) }); return; }
      const read = reader.push(data.toString());
      if (!read) return;
      if (read.kind === 'error') {
        finish({ ok: false, error: `${method}: ${read.error}` });
        return;
      }
      const msg = read.msg;
      gate.replied(msg);
      if (msg.error) {
        const data = msg.error.data as { errorCode?: unknown } | undefined;
        const code = typeof data?.errorCode === 'string' ? data.errorCode : typeof msg.error.code === 'number' ? msg.error.code : undefined;
        finish({ ok: false, error: `${method}: ${String(msg.error.message ?? 'error')}`, code });
        return;
      }
      finish({ ok: true, result: msg.result });
    });
    socket.connect(port, host, () => {
      try { lease?.(); } catch (error) { finish({ ok: false, error: String(error) }); return; }
      if (done) return;
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n', (err?: Error | null) => {
        if (err) return;
        written = true;
        gate.written();
      });
    });
  });
}
