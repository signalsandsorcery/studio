/** @jest-environment node */
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { measureRecordingDelay } from '../measure-recording-delay';

const WITH = { inputDeviceId: 'mic', outputDeviceId: 'speakers' };
const heard = (roundTripFrames: number | null, more: object = {}): BridgeResult<unknown> =>
  ({ ok: true, data: { mode: 'loopback', roundTripFrames, uncertaintyFrames: 48, engineSampleRate: 48000, measuredWith: WITH, ...more } });
const refused = (errorCode: string, why?: string): BridgeResult<unknown> => ({ ok: false, error: 'no', errorCode, details: why ? { why } : undefined });
/** The clicks answer in this order; one more than there are is a mistake of the caller. */
async function run(...answers: Array<BridgeResult<unknown>>): Promise<{ clicks: number; result: unknown }> {
  let clicks = 0;
  const result = await measureRecordingDelay(async () => {
    if (clicks === answers.length) throw new Error('one click too many');
    return answers[clicks++];
  }).catch((err: { code?: string; message: string; retryable?: boolean }) => ({ code: err.code, message: err.message, retryable: err.retryable }));
  return { clicks, result };
}

it('takes the middle one of three that agree', async () => {
  expect(await run(heard(500), heard(470), heard(481))).toEqual({ clicks: 3, result: { samples: 481, sampleRate: 48000, uncertaintySamples: 48, measuredWith: WITH } });
});

it('three milliseconds apart still agree, one frame more do not: then it names no number', async () => {
  expect((await run(heard(100), heard(244), heard(200))).result).toMatchObject({ samples: 200 });
  expect((await run(heard(100), heard(245), heard(200))).result).toMatchObject({ code: 'NOT_CLEAR', retryable: true });
  // At 96 kHz the same time is twice as many frames.
  expect((await run(...[100, 388, 200].map((n) => heard(n, { engineSampleRate: 96000 })))).result).toMatchObject({ samples: 200 });
});

it('one click that a sleeping speaker swallows is asked for again, a second one ends it', async () => {
  expect(await run(heard(null), heard(480), heard(480), heard(480))).toMatchObject({ clicks: 4, result: { samples: 480 } });
  expect(await run(heard(480), heard(null), heard(null))).toMatchObject({ clicks: 3, result: { code: 'NOT_HEARD', retryable: true } });
});

it('a delay below zero is kept as none', async () => {
  expect((await run(heard(-3), heard(-2), heard(-4))).result).toMatchObject({ samples: 0 });
});

it('answers of two devices are no measurement', async () => {
  expect((await run(heard(480), heard(480), heard(480, { measuredWith: { ...WITH, inputDeviceId: 'usb' } }))).result).toMatchObject({ code: 'DEVICE_CHANGED' });
});

it.each([
  ['playing', 'Stop the playback first', true],
  ['deviceBusy', 'in use by a recording', true],
  ['noOutput', 'Choose an output device first', false],
  ['outputNotSteady', 'did not run evenly', true],
  ['noisyFloor', 'too loud around the microphone', true],
])('the refusal %s ends it at the first click and says what to do', async (why, words, retryable) => {
  const { clicks, result } = await run(refused('RECORDING_REFUSED', why));
  expect([clicks, result]).toEqual([1, { code: 'RECORDING_REFUSED', message: expect.stringContaining(words) as string, retryable }]);
});

it('any other refusal keeps the engine\'s words', async () => {
  expect((await run(refused('ENGINE_BUSY'))).result).toMatchObject({ code: 'MEASURING' });
  expect((await run(refused('RECORDING_FAILED', 'inputLost'))).result).toMatchObject({ code: 'RECORDING_FAILED', message: 'The delay was not measured: no. The earlier value stays in use.' });
});

it.each([
  ['an older engine, which only listens', { mode: undefined, onsetFrames: 300 }],
  ['half a frame', { roundTripFrames: 1.5 }],
  ['no rate', { engineSampleRate: 0 }],
  ['no devices', { measuredWith: null }],
])('an answer that says no delay is none: %s', async (_name, more) => {
  expect(await run(heard(480, more))).toMatchObject({ clicks: 1, result: { code: 'INVALID_ENGINE_RESPONSE' } });
});
