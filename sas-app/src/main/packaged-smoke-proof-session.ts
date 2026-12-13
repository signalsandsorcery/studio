/** Packaged implementation of join-v2 authentication. No registration or I/O on import. */
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import type { Socket } from 'net';

export interface SmokeProofIdentity {
  validatedSmoke: true;
  nonce: string;
  key: string;
  pid: number;
  corePid: number;
  mcpPort: 21870;
  /** Must check the original lifecycle incarnation, not the latest child at the same port. */
  assertOwned: () => void;
  /** Begin bounded owned teardown when the authenticated connection closes. */
  onSocketClosed: () => void;
}
export interface SmokeProofSession {
  challenge(socket: Socket, input: unknown): { mac: string };
  authorize(socket: Socket, headers: IncomingHttpHeaders, rawBody: Buffer): void;
  revoke(): void;
}
const HEX = /^[a-f0-9]{64}$/;

export function createSmokeProofSession(identity: SmokeProofIdentity): SmokeProofSession {
  const { nonce, key, pid, corePid, mcpPort, assertOwned, onSocketClosed } = identity;
  if (identity.validatedSmoke !== true || !HEX.test(nonce) || !HEX.test(key) ||
      !Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(corePid) || corePid <= 1 ||
      pid === corePid || mcpPort !== 21870 || typeof assertOwned !== 'function' || typeof onSocketClosed !== 'function') {
    throw new Error('Validated smoke identity required');
  }
  let bound: Socket | null = null;
  let dead = false;
  let sequence = 0;
  const mac = (text: string): string => createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex');
  const revoke = (): void => {
    dead = true;
    bound?.removeListener('close', closed);
  };
  const closed = (): void => {
    if (dead) return;
    revoke();
    onSocketClosed();
  };
  const refuse = (): never => { revoke(); throw new Error('Smoke proof refused'); };
  const checkOwnership = (): void => {
    if (dead) refuse();
    try { assertOwned(); } catch { refuse(); }
  };
  return {
    challenge(socket: Socket, input: unknown): { mac: string } {
      checkOwnership();
      if (bound || !socket || socket.destroyed || !input || typeof input !== 'object') return refuse();
      if (!('nonce' in input) || input.nonce !== nonce || !('challenge' in input) ||
          typeof input.challenge !== 'string' || !HEX.test(input.challenge)) return refuse();
      bound = socket;
      socket.once('close', closed);
      return { mac: mac(`sas-smoke-v1\n${nonce}\n${input.challenge}\n${pid}\n${corePid}\n${mcpPort}`) };
    },
    authorize(socket: Socket, headers: IncomingHttpHeaders, rawBody: Buffer): void {
      checkOwnership();
      if (!bound || socket !== bound || socket.destroyed || !Buffer.isBuffer(rawBody) || rawBody.length > 1024 * 1024) refuse();
      const next = headers['x-sas-smoke-seq'];
      if (next !== String(sequence + 1) || !Number.isSafeInteger(sequence + 1)) refuse();
      const supplied = headers['x-sas-smoke-mac'];
      const digest = createHash('sha256').update(rawBody).digest('hex');
      const expected = mac(`request\n${nonce}\n${next}\n${digest}`);
      if (typeof supplied !== 'string' || !HEX.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex'))) refuse();
      sequence++; // Consumed before dispatch: an uncertain mutation cannot be replayed.
    },
    revoke,
  };
}
