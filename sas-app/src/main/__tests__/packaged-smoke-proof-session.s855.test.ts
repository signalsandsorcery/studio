/** @jest-environment node */
import { createHash, createHmac } from 'crypto';
import { Socket } from 'net';
import { createSmokeProofSession } from '../packaged-smoke-proof-session';

const nonce = 'a'.repeat(64);
const key = 'b'.repeat(64);
const challenge = 'c'.repeat(64);
const hmac = (text: string): string => createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex');
const body = Buffer.from('{"action":"create_project"}');
function headers(sequence = '1', bytes = body): Record<string, string> {
  return { 'x-sas-smoke-seq': sequence, 'x-sas-smoke-mac': hmac(`request\n${nonce}\n${sequence}\n${createHash('sha256').update(bytes).digest('hex')}`) };
}
function fixture(): { session: ReturnType<typeof createSmokeProofSession>; socket: Socket; owned: jest.Mock; closed: jest.Mock } {
  const owned = jest.fn();
  const closed = jest.fn();
  const session = createSmokeProofSession({ validatedSmoke: true, nonce, key, pid: 101, corePid: 102, mcpPort: 21870, assertOwned: owned, onSocketClosed: closed });
  const socket = new Socket(); // Unconnected; no listening port or network I/O.
  return { session, socket, owned, closed };
}

test('matches the launcher challenge and consumes exact-body requests in order', () => {
  const { session, socket, owned } = fixture();
  expect(session.challenge(socket, { nonce, challenge })).toEqual({ mac: hmac(`sas-smoke-v1\n${nonce}\n${challenge}\n101\n102\n21870`) });
  session.authorize(socket, headers(), body);
  session.authorize(socket, headers('2'), body);
  expect(owned).toHaveBeenCalledTimes(3);
  session.revoke();
  expect(socket.listenerCount('close')).toBe(0);
});

test.each(['replay', 'altered bytes', 'replacement socket', 'noncanonical sequence', 'bad MAC', 'repeated challenge', 'closed socket', 'lost ownership', 'explicit revoke'])('%s permanently refuses the original session', reason => {
  const { session, socket, owned } = fixture();
  session.challenge(socket, { nonce, challenge });
  session.authorize(socket, headers(), body);
  const attempt = (): void => {
    switch (reason) {
      case 'replay': session.authorize(socket, headers(), body); break;
      case 'altered bytes': session.authorize(socket, headers('2'), Buffer.from('different')); break;
      case 'replacement socket': session.authorize(new Socket(), headers('2'), body); break;
      case 'noncanonical sequence': session.authorize(socket, headers('02'), body); break;
      case 'bad MAC': session.authorize(socket, { ...headers('2'), 'x-sas-smoke-mac': 'f'.repeat(64) }, body); break;
      case 'repeated challenge': session.challenge(socket, { nonce, challenge }); break;
      case 'closed socket': socket.emit('close'); session.authorize(socket, headers('2'), body); break;
      case 'lost ownership': owned.mockImplementation(() => { throw new Error('private details'); }); session.authorize(socket, headers('2'), body); break;
      case 'explicit revoke': session.revoke(); session.authorize(socket, headers('2'), body); break;
    }
  };
  expect(attempt).toThrow('Smoke proof refused');
  owned.mockReset();
  expect(() => session.authorize(socket, headers('2'), body)).toThrow('Smoke proof refused');
  expect(socket.listenerCount('close')).toBe(0);
});

test('wrong challenge nonce poisons session without disclosing key', () => {
  const { session, socket } = fixture();
  expect(() => session.challenge(socket, { nonce: 'd'.repeat(64), challenge })).toThrow('Smoke proof refused');
  expect(() => session.challenge(socket, { nonce, challenge })).toThrow('Smoke proof refused');
});

test('authenticated socket closure triggers owned shutdown exactly once', () => {
  const { session, socket, closed } = fixture();
  session.challenge(socket, { nonce, challenge });
  socket.emit('close'); socket.emit('close');
  session.revoke();
  expect(closed).toHaveBeenCalledTimes(1);
  expect(() => session.authorize(socket, headers(), body)).toThrow('Smoke proof refused');
});
