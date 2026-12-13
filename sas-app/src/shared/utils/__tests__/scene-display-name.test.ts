import { getSceneDisplayName } from '../scene-display-name';

describe('getSceneDisplayName', () => {
  it('returns displayName when set', () => {
    expect(getSceneDisplayName({ name: '76b0bf', displayName: 'My Cool Scene' })).toBe('My Cool Scene');
  });

  it('returns name (6-char prefix) when displayName is null', () => {
    expect(getSceneDisplayName({ name: '76b0bf', displayName: null })).toBe('76b0bf');
  });

  it('returns name when displayName is undefined', () => {
    expect(getSceneDisplayName({ name: 'a2c1d3' })).toBe('a2c1d3');
  });

  it('returns name when displayName is empty string', () => {
    expect(getSceneDisplayName({ name: 'a2c1d3', displayName: '' })).toBe('a2c1d3');
  });

  it('never returns a full UUID', () => {
    // Ensure the helper only uses name (short) not id (UUID)
    const result = getSceneDisplayName({ name: '76b0bf', displayName: null });
    expect(result.length).toBeLessThanOrEqual(6);
  });
});
