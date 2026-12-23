/**
 * The arrange editor asks for its meters once. A refused ask, a time-out or a restarted engine must not leave them
 * still while the editor is open; a closed editor must not switch them on again.
 */
type Listener = (event: { eventName: string }) => void;
const listeners: Listener[] = [];
jest.mock('../../../audio-engine/engine-client', () => ({
  onSharedEngineEvent: (l: Listener): (() => void) => {
    listeners.push(l);
    return (): void => undefined;
  },
}));

import { __resetArrangementLevelStreamForTests, setArrangementLevelStream } from '../arrangement-level-stream';

type Reply = { ok: true; data: true } | { ok: false; errorCode?: string };
const ON: Reply = { ok: true, data: true };
const engine = jest.fn<Promise<Reply>, [boolean]>();

beforeEach(() => {
  jest.useFakeTimers();
  __resetArrangementLevelStreamForTests();
  listeners.length = 0;
  engine.mockReset().mockResolvedValue(ON);
});
afterEach(() => jest.useRealTimers());

it('a refused ask is answered as it was, and tried again after a second', async () => {
  engine.mockResolvedValueOnce({ ok: false, errorCode: 'ENGINE_BUSY' });
  expect(await setArrangementLevelStream(true, engine)).toEqual({ ok: false, errorCode: 'ENGINE_BUSY' });
  await jest.advanceTimersByTimeAsync(1_000);
  expect(engine.mock.calls).toEqual([[true], [true]]);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(engine).toHaveBeenCalledTimes(2);
});

it('an engine restart switches it on again, only while the editor wants it', async () => {
  await setArrangementLevelStream(true, engine);
  listeners.forEach((l) => l({ eventName: 'projectLoaded' }));
  await jest.advanceTimersByTimeAsync(0);
  expect(engine.mock.calls).toEqual([[true], [true]]);
  await setArrangementLevelStream(false, engine);
  listeners.forEach((l) => l({ eventName: 'projectLoaded' }));
  await jest.advanceTimersByTimeAsync(60_000);
  expect(engine.mock.calls).toEqual([[true], [true], [false]]);
});

it('closing the editor ends a waiting retry, also when the slow answer comes after it closed', async () => {
  let answer: (r: Reply) => void = () => undefined;
  engine.mockReturnValueOnce(new Promise<Reply>((r) => (answer = r)));
  const first = setArrangementLevelStream(true, engine);
  await setArrangementLevelStream(false, engine);
  answer({ ok: false });
  await first;
  await jest.advanceTimersByTimeAsync(60_000);
  expect(engine.mock.calls).toEqual([[true], [false]]);
});

it('an engine without the stream is not asked again', async () => {
  engine.mockResolvedValue({ ok: false, errorCode: 'METHOD_NOT_FOUND' });
  await setArrangementLevelStream(true, engine);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(engine).toHaveBeenCalledTimes(1);
});

it('a late yes to an older ask does not end the retry of a newer one', async () => {
  let answer: (r: Reply) => void = () => undefined;
  engine.mockReturnValueOnce(new Promise<Reply>((r) => (answer = r)));
  const first = setArrangementLevelStream(true, engine);
  await setArrangementLevelStream(false, engine);
  engine.mockResolvedValueOnce({ ok: false });
  await setArrangementLevelStream(true, engine);
  answer(ON);
  await first;
  await jest.advanceTimersByTimeAsync(1_000);
  expect(engine.mock.calls).toEqual([[true], [false], [true], [true]]);
});
