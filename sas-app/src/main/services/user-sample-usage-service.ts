/**
 * User Sample Usage Service — answers "what breaks if I remove this pack?": nothing. A project keeps its own copy of
 * every sound it uses (the engine imports a sampler's files into the project), so no track plays from the pack's folder.
 * What goes is the choice: the pack's sounds can no longer be picked. The report's shape is the one its tool and
 * Settings read; the counts were the retired music database's.
 */

import type { UserSamplePackUsage } from '../../shared/types/user-samples.types';

export class UserSampleUsageService {
  static async checkUsage(packId: string): Promise<UserSamplePackUsage> {
    return { packId, referencingTrackCount: 0, currentlyArmedCount: 0, projectCount: 0, projects: [] };
  }
}
