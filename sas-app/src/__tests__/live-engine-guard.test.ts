/** @jest-environment node */
import { afterEach, describe, expect, it } from '@jest/globals';
import * as net from 'net';

/** jest.live-engine-guard.js: a unit test never reaches the Studio that runs on the same computer. */
describe('a unit test and a running Studio', () => {
  const open: net.Socket[] = [];
  afterEach(() => { for (const one of open.splice(0)) one.destroy(); });
  const reach = (connect: () => net.Socket): Promise<string> => new Promise((resolve) => {
    const socket = connect();
    open.push(socket);
    socket.once('connect', () => resolve('connected'));
    socket.once('error', (error) => resolve(error.message));
  });

  it.each([
    ['options', (port: number) => net.connect({ port, host: '127.0.0.1' })],
    ['a port', (port: number) => net.createConnection(port, '127.0.0.1')],
    ['a socket of its own', (port: number) => new net.Socket().connect(port, '127.0.0.1')],
  ])('with %s, its ports are refused and any other is reached', async (_way, connect) => {
    const server = net.createServer();
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      expect(await reach(() => connect((server.address() as net.AddressInfo).port))).toBe('connected');
      expect(await reach(() => connect(9998))).toContain('never reach a running Studio');
      expect(await reach(() => connect(10_010))).toContain('never reach a running Studio');
    } finally {
      server.close();
    }
  });
});
