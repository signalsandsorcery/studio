/**
 * @jest-environment node
 *
 * Runs the reviewed planner and core-inventory tests (plan-linux-core-stage.node.cjs, kept byte-identical to the
 * reviewed file) under node's test runner, so CI guards plan-linux-core-stage.js and read-linux-core-build-inventory.js;
 * and linux-protocol-kinds.node.cjs (#526), the codec-table parser both Linux build inventories use.
 * The fixture builds its executables from /bin/true, a Linux ELF only on Linux: elsewhere the suite is skipped by name.
 */
import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

const onLinux = process.platform === 'linux';

describe('the reviewed Linux core planner tests', () => {
  (onLinux ? it : it.skip)('pass under node --test (Linux only: the fixture ELF is /bin/true)', () => {
    const file = path.join(__dirname, 'plan-linux-core-stage.node.cjs');
    const run = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', timeout: 120_000 });
    const out = `${run.stdout}\n${run.stderr}`;
    expect({ status: run.status, failed: /^# fail 0$/m.test(out) }).toEqual({ status: 0, failed: true });
    expect(Number(/^# pass (\d+)$/m.exec(out)?.[1] ?? 0)).toBeGreaterThanOrEqual(29);
  });

  // #526: the codec-table parser both inventories use (no ELF fixture: runs on every OS with git).
  it('the protocol-kinds parser tests pass under node --test', () => {
    const file = path.join(__dirname, 'linux-protocol-kinds.node.cjs');
    const run = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', timeout: 120_000 });
    const out = `${run.stdout}\n${run.stderr}`;
    expect({ status: run.status, failed: /^# fail 0$/m.test(out) }).toEqual({ status: 0, failed: true });
    expect(Number(/^# pass (\d+)$/m.exec(out)?.[1] ?? 0)).toBeGreaterThanOrEqual(13);
  });
});
