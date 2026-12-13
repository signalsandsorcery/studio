import { getAudioEnginePort, setAudioEnginePort } from '../port-registry';

describe('port-registry', () => {
  afterEach(() => {
    // Reset to default
    setAudioEnginePort(9998);
  });

  it('returns default port 9998', () => {
    expect(getAudioEnginePort()).toBe(9998);
  });

  it('round-trips a custom port', () => {
    setAudioEnginePort(10001);
    expect(getAudioEnginePort()).toBe(10001);
  });

  it('overwrites previous value', () => {
    setAudioEnginePort(10001);
    setAudioEnginePort(10005);
    expect(getAudioEnginePort()).toBe(10005);
  });
});
