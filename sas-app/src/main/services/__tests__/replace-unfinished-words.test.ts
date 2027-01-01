/**
 * @jest-environment node
 *
 * What one reads after a Save As that replaced a project was cut off on Windows.
 */
import { describe, expect, it } from '@jest/globals';
import { noticeBanner } from '../core-project-notices';

describe('a replace that did not finish', () => {
  const path = 'C:\\Songs\\Night Drive.sasproject';

  it('says by name that the earlier project is back', () => {
    const told = noticeBanner({ kind: 'replaceUnfinished', path, restored: true, why: 'the replace had not ended', folders: [] });
    expect(told).toMatchObject({ severity: 'info', sticky: false });
    expect(told?.message).toContain('"Night Drive"');
    expect(told?.message).not.toContain('the replace had not ended');
  });

  it('stays, and names the folders, while the earlier project is not back', () => {
    const kept = 'C:\\Songs\\.tmp-replaced-1';
    const told = noticeBanner({ kind: 'replaceUnfinished', path, restored: false, why: 'os error 32', folders: [kept] });
    expect(told).toMatchObject({ severity: 'warning', sticky: true });
    expect(told?.message).toContain(kept);
    expect(told?.message).toContain('Nothing was deleted.');
    expect(told?.message).not.toContain('os error');
    expect(noticeBanner({ kind: 'replaceUnfinished', path, restored: false })?.message).not.toContain('It is in');
  });
});
