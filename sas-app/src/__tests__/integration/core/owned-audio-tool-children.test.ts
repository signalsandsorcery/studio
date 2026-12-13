/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { once } from 'events';
import path from 'path';
import { runAudioTool } from '../../../main/services/arranger/audio-tool-master';
import { OwnedAudioToolChildren } from './owned-audio-tool-children';

describe('owned S-877 audio-tool children', () => {
  it('observes success and early nonzero exit through the actual audio-tool helper', async () => {
    const owned = new OwnedAudioToolChildren();
    try {
      for (const code of [0, 17]) {
        const before = owned.checkpoint();
        const result = await runAudioTool(
          { command: process.execPath, prefixArgs: ['-e', `process.exit(${code})`], spawn: owned.spawn },
          [], { timeoutMs: 5000 },
        );
        const [receipt] = owned.drainedSince(before, 1);
        expect(receipt?.pid).toBeGreaterThan(0);
        expect(receipt?.code).toBe(code);
        expect(result).toMatchObject({ code, timedOut: false, aborted: false });
      }
    } finally {
      await owned.dispose();
    }
  });

  it('fails with an exact still-live child and passes after disposal', async () => {
    const owned = new OwnedAudioToolChildren();
    const child = owned.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const closed = once(child, 'close');
    try {
      await once(child, 'spawn');
      expect(() => owned.drainedSince(0, 1)).toThrow(/has not closed/);
    } finally {
      await owned.dispose();
      await closed;
    }
    expect(owned.drainedSince(0, 1)[0]?.pid).toBe(child.pid);
  });

  it('requires positive launch observation and refuses a failed spawn', async () => {
    const owned = new OwnedAudioToolChildren();
    expect(() => owned.drainedSince(0, 1)).toThrow(/observed 0/);
    expect(owned.drainedSince(0, 0)).toEqual([]);
    const result = await runAudioTool(
      { command: path.join(process.execPath, 'missing-child.exe'), spawn: owned.spawn },
      [], { timeoutMs: 5000 },
    );
    expect(result.stderr).toContain('SPAWN_FAILED');
    expect(() => owned.drainedSince(0, 1)).toThrow(/spawn observation unavailable/);
  });

  it('observes actual close before the in-flight abort returns', async () => {
    const owned = new OwnedAudioToolChildren();
    const abort = new AbortController();
    const observed = (() => {
      const child = owned.spawn(process.execPath, ['-e', 'console.log("READY"); setInterval(() => {}, 1000)'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.once('data', () => abort.abort());
      return child;
    }) as unknown as typeof owned.spawn;
    try {
      const r = await runAudioTool({ command: process.execPath, spawn: observed },
        [], { timeoutMs: 5000, signal: abort.signal });
      expect(r).toMatchObject({ aborted: true, timedOut: false });
      expect(owned.drainedSince(0, 1)[0]?.closed).toBe(true);
    } finally {
      await owned.dispose();
    }
  });
});
