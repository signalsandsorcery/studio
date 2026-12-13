/** @jest-environment node */
import { StartupFailureBoundary } from '../startup-failure-boundary';
import { wireRustCoreStartup } from '../rust-core-startup';
import { wireCoreIntentSink } from '../core-intent-sink';
import { wireGoalVerification } from '../goals/goal-verification-wiring';

jest.mock('../core-intent-sink', () => ({ wireCoreIntentSink: jest.fn() }));
jest.mock('../goals/goal-verification-wiring', () => ({ wireGoalVerification: jest.fn() }));
afterEach(() => { jest.useRealTimers(); jest.resetAllMocks(); });

test('core wiring failure aborts readiness, cleans only registered owners, and exits unsuccessfully', async () => {
  const events: string[] = [];
  const exit = jest.fn((code: number) => { events.push(`exit:${code}`); });
  const boundary = new StartupFailureBoundary(exit, jest.fn());
  const foreign = jest.fn();
  const ready = jest.fn();
  jest.mocked(wireCoreIntentSink).mockImplementation(() => { throw new Error('intent unavailable'); });
  await boundary.run(async () => {
    boundary.own(() => { expect(boundary.failed).toBe(true); events.push('owned child'); });
    boundary.own(() => { events.push('owned window'); });
    await wireRustCoreStartup();
    ready();
  });
  expect(wireGoalVerification).toHaveBeenCalledTimes(1);
  expect(ready).not.toHaveBeenCalled();
  expect(foreign).not.toHaveBeenCalled();
  expect(events).toEqual(['owned window', 'owned child', 'exit:1']);
  expect(exit).toHaveBeenCalledTimes(1);
});

test('cleanup throw and hang cannot suppress remaining cleanup or unsuccessful exit', async () => {
  jest.useFakeTimers();
  const exit = jest.fn(); const report = jest.fn(); const remaining = jest.fn();
  const boundary = new StartupFailureBoundary(exit, report, 20);
  boundary.own(remaining);
  boundary.own(() => new Promise<void>(() => { /* wedged owned service */ }));
  boundary.own(() => { throw new Error('cleanup failed'); });
  const task = boundary.run(async () => { throw new Error('startup failed'); });
  await jest.runAllTimersAsync();
  await task;
  expect(remaining).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(3);
  expect(exit).toHaveBeenCalledWith(1);
});

test('healthy startup does not run cleanup or terminate', async () => {
  const exit = jest.fn(); const cleanup = jest.fn(); const ready = jest.fn();
  const boundary = new StartupFailureBoundary(exit, jest.fn());
  await boundary.run(async () => { boundary.own(cleanup); await wireRustCoreStartup(); ready(); });
  expect(ready).toHaveBeenCalledTimes(1);
  expect(cleanup).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
});

test('failure is permanent and cleanup cannot be repeated', async () => {
  const exit = jest.fn(); const cleanup = jest.fn();
  const boundary = new StartupFailureBoundary(exit, () => { throw new Error('logger failed'); });
  boundary.own(cleanup);
  await boundary.fail(new Error('startup failed'));
  await boundary.fail(new Error('again'));
  await expect(boundary.run(async () => undefined)).rejects.toThrow('already failed');
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledTimes(1);
});
