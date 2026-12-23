import { recordingCutNotice } from '../recording-cut-notice';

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
  it('an ordinary chunk, a take replaced by the next one, and other events say nothing', () => {
    expect(recordingCutNotice(chunk())).toBeNull();
    expect(recordingCutNotice(chunk('superseded'))).toBeNull();
    expect(recordingCutNotice({ eventName: 'transportState', params: { interrupted: 'noSpace' } })).toBeNull();
  });
});
