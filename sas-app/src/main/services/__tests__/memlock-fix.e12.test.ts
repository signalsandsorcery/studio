/**
 * E12 (Steve, D-861): where the Linux .deb installed its memory-lock limit for the audio group, the low-limit notice's
 * fix is a new login; elsewhere (an AppImage, a container, another OS) it stays the engine's own advice.
 */
import { LINUX_INSTALLED_LIMITS, memlockFix } from '../core-playback-notices';

describe('the memory-lock fix (E12)', () => {
  const engine = 'run `ulimit -l unlimited` before starting the app';
  it('is a new login where the .deb installed the limit', () => {
    const fix = memlockFix(engine, 'linux', p => p === LINUX_INSTALLED_LIMITS);
    expect(fix).toContain('log out and back in once');
    expect(fix).toContain('sudo usermod -aG audio $USER');
  });
  it("is the engine's advice without it (an AppImage, a container) and off Linux", () => {
    expect(memlockFix(engine, 'linux', () => false)).toBe(engine);
    expect(memlockFix(null, 'linux', () => false)).toBeNull();
    expect(memlockFix(engine, 'darwin', () => true)).toBe(engine);
  });
});
