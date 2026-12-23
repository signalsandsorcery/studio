/** @jest-environment node */
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { SESSION_END_MS, sessionEnd } from '../session-end';

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the end of the session: shutdown, restart, sign-out', () => {
  it("saves once at the system's question and its announcement, and asks nothing for a while", async () => {
    let clock = 1_000;
    let finish: () => void = () => undefined;
    const save = jest.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const end = sessionEnd(save, jest.fn(), () => clock);
    const window = new EventEmitter();
    end.watch(window, 'query-session-end', 'session-end');
    expect(end.ending()).toBe(false);
    window.emit('query-session-end');
    expect(end.ending()).toBe(true);
    window.emit('session-end');
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    finish();
    await settle();
    // Another program called it off: the next real one saves again, and a quit in between asks as always.
    clock += SESSION_END_MS;
    expect(end.ending()).toBe(false);
    window.emit('query-session-end');
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('a save that fails is noted and stops nothing', async () => {
    const warn = jest.fn();
    const end = sessionEnd(() => { throw new Error('disk full'); }, warn);
    const window = new EventEmitter();
    end.watch(window, 'session-end');
    window.emit('session-end');
    await settle();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ message: 'disk full' }));
    window.emit('session-end');
    await settle();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('the app listens to it, and such a quit is not held for a running take', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
    expect(main).toContain("systemEnd.watch(mainWindow, 'query-session-end', 'session-end')");
    expect(main).toContain("systemEnd.watch(powerMonitor, 'shutdown')");
    expect(main).toContain('!systemEnd.ending() && holdRecordingClose()');
  });
});
