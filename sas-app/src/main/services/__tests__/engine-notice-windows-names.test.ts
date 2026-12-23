import { engineNoticeBanner } from '../core-playback-notices';

const ID = 'wasapi:{0.0.0.00000000}.{ed48db04-3676-4fa8-a061-e7c571064943}';

describe('an engine notice on Windows names things as a musician knows them', () => {
  it.each([
    ['unplugged at the start', { kind: 'deviceRefused', device: ID, reason: 'noSuchDevice', fallback: 'default' }],
    ['refused', { kind: 'deviceRefused', device: ID, reason: 'format' }],
  ])('an output is never its id (%s)', (_what, n) => {
    const m = engineNoticeBanner(n, 'win32')!.message;
    expect(m).toMatch(/the audio output you chose/i);
    expect(m).not.toContain('wasapi');
  });
  it('a recording is its file name, not its whole path', () => {
    const m = engineNoticeBanner({ kind: 'takeRecovered', filePath: 'C:\\Music\\takes\\take-1.wav' }, 'win32')!.message;
    expect(m).toContain('take-1.wav');
    expect(m).not.toContain('Music');
  });
});
