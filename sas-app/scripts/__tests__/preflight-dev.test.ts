/**
 * Regression tests for the dev-startup preflight.
 *
 * The bug these lock down: a dev run that dies hard (disk full, OOM, SIGKILL)
 * orphans the Vite dev server, which keeps holding port 5173 bound to the IPv6
 * loopback ONLY. Every port guard here used to probe 127.0.0.1 exclusively, so
 * it bound fine and reported "available" — while Vite (strictPort: true) died
 * with EADDRINUSE and took the whole `concurrently -k` stack with it. Clearing
 * disk space did not help; the orphan had to be reaped first.
 */

import * as net from 'net';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const portChecker = require('../utils/port-checker');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const preflight = require('../preflight-dev');

interface ProcInfo {
  pid: number;
  ppid: number;
  command: string;
}

const PROJECT_ROOT = '/Users/dev/sas-platform/sas-app';

/** Bind a listener on one specific loopback family, or skip if unavailable. */
function listenOn(host: string): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(0, host, () => resolve(server));
  });
}

function closeServer(server: net.Server | null): Promise<void> {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

describe('port-checker: IPv6-only listener detection', () => {
  it('reports a port as in use when it is held on IPv6 loopback only', async () => {
    const server = await listenOn('::1');
    if (!server) {
      // No IPv6 on this machine — the failure mode cannot occur here.
      return;
    }

    const port = (server.address() as net.AddressInfo).port;

    try {
      // The regression: an IPv4-only probe binds fine and says "free".
      const ipv4Probe = await portChecker.probeBind(port, '127.0.0.1');
      expect(ipv4Probe).toBe('free');

      // The fix: isPortInUse must consult every loopback family.
      await expect(portChecker.isPortInUse(port)).resolves.toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it('reports a port as in use when it is held on IPv4 loopback only', async () => {
    const server = await listenOn('127.0.0.1');
    if (!server) return;

    const port = (server.address() as net.AddressInfo).port;

    try {
      await expect(portChecker.isPortInUse(port)).resolves.toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it('reports a genuinely free port as free', async () => {
    // Grab a port, then release it, so we know nothing else holds it.
    const server = await listenOn('127.0.0.1');
    const port = (server!.address() as net.AddressInfo).port;
    await closeServer(server);

    await expect(portChecker.isPortInUse(port)).resolves.toBe(false);
  });

  it('probes do not leak listeners — a probed port stays bindable', async () => {
    const server = await listenOn('127.0.0.1');
    const port = (server!.address() as net.AddressInfo).port;
    await closeServer(server);

    await portChecker.isPortInUse(port);
    await portChecker.isPortInUse(port);

    // If probeBind resolved before its socket finished closing, this would race.
    const reuse = await listenOn('127.0.0.1');
    expect(reuse).not.toBeNull();
    await closeServer(reuse);
  });
});

describe('preflight: process ownership', () => {
  it('claims a vite process from this checkout', () => {
    const command = `node ${PROJECT_ROOT}/node_modules/.bin/vite`;
    expect(preflight.isOwnedByThisRepo(command, PROJECT_ROOT)).toBe(true);
  });

  it('does NOT claim an unrelated process on the same port', () => {
    const command = 'node /Users/dev/some-other-app/node_modules/.bin/vite';
    expect(preflight.isOwnedByThisRepo(command, PROJECT_ROOT)).toBe(false);
  });

  it('does NOT claim a sibling checkout of the same repo', () => {
    const command = 'node /Users/dev/sas-platform-worktree/sas-app/node_modules/.bin/vite';
    expect(preflight.isOwnedByThisRepo(command, PROJECT_ROOT)).toBe(false);
  });

  it('does NOT claim a process whose command line is unreadable', () => {
    expect(preflight.isOwnedByThisRepo('', PROJECT_ROOT)).toBe(false);
    expect(preflight.isOwnedByThisRepo(undefined, PROJECT_ROOT)).toBe(false);
  });
});

describe('preflight: orphaned supervisor chain', () => {
  /** The real tree observed after a crash: cross-env <- npm <- vite <- esbuild. */
  const ORPHAN_TREE: Record<number, ProcInfo> = {
    97471: { pid: 97471, ppid: 97451, command: `node ${PROJECT_ROOT}/node_modules/.bin/vite` },
    97451: { pid: 97451, ppid: 97441, command: 'npm run dev' },
    97441: {
      pid: 97441,
      ppid: 1,
      command: `node ${PROJECT_ROOT}/node_modules/.bin/cross-env SKIP_ELECTRON_PLUGIN=true npm run dev`
    }
  };

  const describeFrom =
    (tree: Record<number, ProcInfo>) =>
    (pid: number): ProcInfo | null =>
      tree[pid] ?? null;

  it('collects the whole repo-owned chain up to the orphaned root', () => {
    const chain = preflight.collectRepoProcessChain(
      97471,
      PROJECT_ROOT,
      describeFrom(ORPHAN_TREE)
    );

    // `npm run dev` (97451) has no repo path in its command line, so the walk
    // stops there — killing the leaf is what actually frees the port.
    expect(chain.map((p: ProcInfo) => p.pid)).toEqual([97471]);
  });

  it('walks past intermediate processes that carry the repo path', () => {
    const tree: Record<number, ProcInfo> = {
      ...ORPHAN_TREE,
      97451: {
        pid: 97451,
        ppid: 97441,
        command: `npm run dev --prefix ${PROJECT_ROOT}`
      }
    };

    const chain = preflight.collectRepoProcessChain(97471, PROJECT_ROOT, describeFrom(tree));

    expect(chain.map((p: ProcInfo) => p.pid)).toEqual([97471, 97451, 97441]);
  });

  it('returns an empty chain for a foreign port holder (never killed)', () => {
    const tree: Record<number, ProcInfo> = {
      500: { pid: 500, ppid: 1, command: 'node /opt/other-service/server.js' }
    };

    const chain = preflight.collectRepoProcessChain(500, PROJECT_ROOT, describeFrom(tree));

    expect(chain).toEqual([]);
  });

  it('stops at an unreadable process rather than walking to init', () => {
    const chain = preflight.collectRepoProcessChain(12345, PROJECT_ROOT, () => null);
    expect(chain).toEqual([]);
  });

  it('terminates on a PPID cycle instead of looping forever', () => {
    const tree: Record<number, ProcInfo> = {
      10: { pid: 10, ppid: 11, command: `node ${PROJECT_ROOT}/a.js` },
      11: { pid: 11, ppid: 10, command: `node ${PROJECT_ROOT}/b.js` }
    };

    const chain = preflight.collectRepoProcessChain(10, PROJECT_ROOT, describeFrom(tree));

    expect(chain.map((p: ProcInfo) => p.pid)).toEqual([10, 11]);
  });

  it('never walks into PID 1', () => {
    const tree: Record<number, ProcInfo> = {
      1: { pid: 1, ppid: 0, command: `/sbin/launchd ${PROJECT_ROOT}` }
    };

    const chain = preflight.collectRepoProcessChain(1, PROJECT_ROOT, describeFrom(tree));

    expect(chain).toEqual([]);
  });
});

describe('preflight: port policy', () => {
  it('guards the Vite port that vite.config.mts pins with strictPort', () => {
    expect(preflight.VITE_PORT).toBe(5173);
  });

  it('covers the agent-facing ports whose defaults the CLI and MCP assume', () => {
    const ports = preflight.APP_PORTS.map((p: { port: number }) => p.port);
    expect(ports).toEqual(expect.arrayContaining([7654, 7655, 19100]));
  });
});
