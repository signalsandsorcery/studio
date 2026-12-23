/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { UserSampleUsageService } from '../user-sample-usage-service';

describe('UserSampleUsageService.checkUsage', () => {
  it('no project depends on a pack: each keeps its own copy of the sounds it uses', async () => {
    expect(await UserSampleUsageService.checkUsage('user-drums-mine'))
      .toEqual({ packId: 'user-drums-mine', referencingTrackCount: 0, currentlyArmedCount: 0, projectCount: 0, projects: [] });
  });
});
