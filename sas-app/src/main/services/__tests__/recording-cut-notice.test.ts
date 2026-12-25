import { recordingCutNotice, recordingEnded, recordingGapNotice } from '../recording-cut-notice';

const chunk = (interrupted?: unknown) => ({
  eventName: 'recording.chunkFinalized',
  params: { filePath: 'C:\\\\take\\\\chunk-3.wav', chunkIndex: 3, durationMs: 4000, ...(interrupted === undefined ? {} : { interrupted }) },
});

describe('a recording that ended by itself is told', () => {
  it('a full disk: the cause, what to do, and that the take so far is kept; it stays until dismissed', () => {
    expect(recordingCutNotice(chunk('noSpace'))).toEqual({
      type: 'error',
      title: 'Recording stopped',
      message: 'The disk is full. Free some space, then record again. What you played until then is kept.',
      duration: 0,
    });
  });
  it.each(['ioError', 'diskTooSlow', 'deviceLost', 'rateChanged', 'clockReset', 'budgetReached'])('%s has words of its own', (why) => {
    const m = recordingCutNotice(chunk(why))!.message;
    expect(m).toMatch(/What you played until then is kept\.$/);
    expect(m).not.toContain(why);
    expect(m).not.toMatch(/had to end it/);
  });
  it('a reason this app does not know is still told', () => {
    expect(recordingCutNotice(chunk('somethingNew'))!.message).toBe('The audio engine had to end it. What you played until then is kept.');
  });
  it('a take that ended before its first sound: the cause, and that nothing was recorded', () => {
    const notice = (why: unknown) => ({ eventName: 'projectNotice', params: { kind: 'takeEndedEmpty', why, takeToken: '00' } });
    expect(recordingCutNotice(notice('deviceLost'))!.message).toBe(
      'The input was disconnected. Connect it again, or pick another input. Nothing was recorded.'
    );
    expect(recordingCutNotice(notice('somethingNew'))!.message).toBe('The audio engine had to end it. Nothing was recorded.');
    expect(recordingEnded(notice('deviceLost'))).toEqual({ reason: 'deviceLost', empty: true });
    expect(recordingEnded(chunk('noSpace'))).toEqual({ reason: 'noSpace', empty: false });
    expect(recordingEnded(notice('superseded'))).toBeNull();
    expect(recordingEnded({ eventName: 'projectNotice', params: { kind: 'takeRecovered', why: 'x' } })).toBeNull();
  });
  it('an ordinary chunk, a take replaced by the next one, and other events say nothing', () => {
    expect(recordingCutNotice(chunk())).toBeNull();
    expect(recordingCutNotice(chunk('superseded'))).toBeNull();
    expect(recordingCutNotice({ eventName: 'transportState', params: { interrupted: 'noSpace' } })).toBeNull();
  });
});

describe('sound that is missing in a take is told on its last file', () => {
  const last = (more: object) => ({ eventName: 'recording.chunkFinalized', params: { filePath: '/t/chunk-2.wav', chunkIndex: 2, sampleRate: 48_000, ...more } });
  it.each([
    [{ lostFrames: 14_400, lostAtFrame: 599_000 }, '0.3 s of this recording are missing at 0:12. There is silence in their place.'],
    [{ lostFrames: 43_200, lostAtFrame: 3_840_000, lostCount: 3 }, '0.9 s of this recording are missing in 3 places, the first at 1:20. There is silence in their place.'],
    [{ lostFrames: 512, lostAtFrame: 0 }, 'Less than 0.1 s of this recording is missing at 0:00. There is silence in its place.'],
  ])('%j', (gap, message) => {
    expect(recordingGapNotice(last(gap), () => [{ number: 1, start: 0, end: 9e9 }])).toEqual({ type: 'warning', title: 'Part of the recording is missing', message, duration: 0 });
  });
  it('nothing is said when nothing is missing, or when the engine does not say', () => {
    for (const none of [last({}), last({ lostFrames: 0, lostAtFrame: 0 }), last({ lostFrames: '5' }), { eventName: 'transportState', params: { lostFrames: 5, sampleRate: 48_000 } }]) expect(recordingGapNotice(none, () => [])).toBeNull();
  });
  it('in a recording over a loop the place is the one in its take', () => {
    const loop = (id: string) => (id === 't' ? [{ number: 1, start: 0, end: 96_000 }, { number: 2, start: 96_000, end: 192_000 }] : []);
    const at = (lostAtFrame: number, more = {}) => recordingGapNotice(last({ lostFrames: 14_400, lostAtFrame, ...more }), loop)?.message;
    expect(at(95_999)).toBe('0.3 s of this recording are missing in its take 1 at 0:01. There is silence in their place.');
    expect(at(96_000)).toBe('0.3 s of this recording are missing in its take 2 at 0:00. There is silence in their place.');
    expect(at(150_000, { lostCount: 2 })).toBe('0.3 s of this recording are missing in 2 places, the first in its take 2 at 0:01. There is silence in their place.');
  });
});
