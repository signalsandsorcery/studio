/**
 * Alt-track group methods for PluginHostImpl (SDK 2.66.0; unit form
 * SDK 3.10.0) — panels group owned tracks as ALTERNATIVES (round-robined
 * one-per-loop, staggered by the arranger). An inner array of track ids is a
 * UNIT — tracks that sound together as one alternative (a multi-sound drum
 * fill; every member shares one alt_group_order). DB logic lives in
 * alt-track-group-service (shared with the `track_alternatives` agent tool);
 * transient rotation/pin state lives in alt-track-playback-service.
 *
 * No mutation broadcast from these methods (matches setTrackRole/setTrackVolume
 * precedent): the calling panel refreshes via getPluginTracks() after the
 * await, and agent-path mutations ride the ToolRegistry broadcast instead.
 */

import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { AltGroupError, type AltUnitInput } from '../alt-track-group-service';
import { getAltTrackPlaybackService } from '../alt-track-playback-service';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

function toPluginError(error: unknown): never {
  if (error instanceof AltGroupError) {
    throw new PluginError('VALIDATION_ERROR', error.message, { code: error.code });
  }
  throw error;
}

export function AltTrackMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    async groupTrackAlternatives(
      members: ReadonlyArray<string | readonly string[]>
    ): Promise<void> {
      if (!this.projectId) {
        throw new PluginError('ENGINE_ERROR', 'groupTrackAlternatives requires a bound project');
      }
      if (!Array.isArray(members) || members.length === 0) {
        throw new PluginError(
          'VALIDATION_ERROR',
          'groupTrackAlternatives needs engine track ids (strings or unit arrays)'
        );
      }
      const flat: string[] = [];
      for (const member of members) {
        if (typeof member === 'string') {
          flat.push(member);
        } else if (Array.isArray(member) && member.every((id) => typeof id === 'string')) {
          flat.push(...member);
        } else {
          throw new PluginError(
            'VALIDATION_ERROR',
            'groupTrackAlternatives members must be engine track ids or arrays of them'
          );
        }
      }
      if (flat.length < 2) {
        throw new PluginError(
          'VALIDATION_ERROR',
          'groupTrackAlternatives needs at least 2 engine track ids'
        );
      }
      for (const trackId of flat) {
        this.assertOwned(trackId);
      }
      // Preserve the unit shape while swapping engine ids for DB ids.
      const dbMembers: AltUnitInput[] = [];
      for (const member of members) {
        if (typeof member === 'string') {
          dbMembers.push(await this.requireDbId(member, 'groupTrackAlternatives'));
        } else {
          const unit: string[] = [];
          for (const trackId of member) {
            unit.push(await this.requireDbId(trackId, 'groupTrackAlternatives'));
          }
          dbMembers.push(unit);
        }
      }

      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('alt-tracks: the music DB rows');
      } catch (error: unknown) {
        toPluginError(error);
      }
    }

    async removeTrackAlternative(
      trackId: string,
      _options?: { unit?: boolean }
    ): Promise<void> {
      this.assertOwned(trackId);
      this.assertActiveScene();
      if (!this.projectId) {
        throw new PluginError('ENGINE_ERROR', 'removeTrackAlternative requires a bound project');
      }
      try {
        // { unit: true } removes the track's WHOLE unit (every member sharing
        // its alt_group_order) — how a drum fill leaves the rotation as one.
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('alt-tracks: the music DB rows');
      } catch (error: unknown) {
        toPluginError(error);
      }
    }

    async setAltGroupPinned(_groupId: string, _pinned: boolean): Promise<void> {
      if (!this.projectId) {
        throw new PluginError('ENGINE_ERROR', 'setAltGroupPinned requires a bound project');
      }
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('alt-tracks: the music DB rows');
    }

    async getAltGroupPinStates(): Promise<Record<string, boolean>> {
      const sceneId = this.activeSceneId;
      if (!sceneId || !this.projectId) return {};
      return getAltTrackPlaybackService().getPinStates(this.projectId, sceneId);
    }
  };
}
