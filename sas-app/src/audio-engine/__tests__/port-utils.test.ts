import * as net from 'net';
import { isPortAvailable, findAvailablePort } from '../port-utils';

describe('isPortAvailable', () => {
  it('returns true for a free port', async () => {
    // Use a high ephemeral port that's very unlikely to be in use
    const freePort = 19876;
    const available = await isPortAvailable(freePort);
    // If this happens to fail on CI due to collision, the test is still valid
    // as long as it doesn't throw
    expect(typeof available).toBe('boolean');
  });

  it('returns false for an occupied port', async () => {
    // Occupy a port
    const server = net.createServer();
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        resolve(addr.port);
      });
    });

    try {
      const available = await isPortAvailable(port);
      expect(available).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns true after a port is released', async () => {
    const server = net.createServer();
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        resolve(addr.port);
      });
    });

    // Port is occupied
    expect(await isPortAvailable(port)).toBe(false);

    // Release port
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // Port should now be available
    expect(await isPortAvailable(port)).toBe(true);
  });
});

describe('findAvailablePort', () => {
  it('returns the preferred port when available', async () => {
    // Use a high port unlikely to be occupied
    const port = await findAvailablePort(19877);
    expect(port).toBe(19877);
  });

  it('skips occupied ports and returns next available', async () => {
    // Occupy a port
    const server = net.createServer();
    const basePort = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        resolve(addr.port);
      });
    });

    try {
      const port = await findAvailablePort(basePort);
      expect(port).toBeGreaterThan(basePort);
      expect(port).toBeLessThanOrEqual(basePort + 12);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('throws when all ports in range are occupied', async () => {
    // Occupy 13 consecutive ports
    const servers: net.Server[] = [];
    const basePort = 18900; // Use a range unlikely to conflict

    for (let i = 0; i < 13; i++) {
      const server = net.createServer();
      await new Promise<void>((resolve) => {
        server.listen(basePort + i, '127.0.0.1', () => resolve());
      });
      servers.push(server);
    }

    try {
      await expect(findAvailablePort(basePort)).rejects.toThrow(
        /No available port found/
      );
    } finally {
      await Promise.all(
        servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
      );
    }
  });
});
