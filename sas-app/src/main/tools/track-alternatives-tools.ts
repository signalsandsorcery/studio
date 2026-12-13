/**
 * Alt-track group tool — agent twin of the panel "Alternatives" feature
 * (SDK 2.66.0 groupTrackAlternatives / removeTrackAlternative /
 * setAltGroupPinned / getAltGroupPinStates).
 *
 * Grouped tracks are interchangeable ALTERNATIVES of one part: never played
 * simultaneously. Loop-a playback round-robins one member per loop cycle
 * (alt-track-playback-service); the arranger receives the grouping in the
 * bundle manifest and staggers members across the arrangement. DB logic is
 * the shared alt-track-group-service — identical semantics to the host
 * methods, so panel and agent can never drift.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { requireProjectAsync, findTrackBySelector } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { AltGroupError, type AltUnitInput } from '../services/alt-track-group-service';

type AltAction = 'group' | 'ungroup' | 'pin' | 'unpin' | 'status';

interface ResolvedMember {
  engineTrackId: string;
  trackName: string;
  dbId: string;
  sceneId: string | null;
  altGroupId: string | null;
}

// A track's row was the retired music DB's (D-672); track_alternatives is core-routed on a core project. Called inside the
// handler's try, so the caught envelope is unchanged.
function lookupDbRow(_projectId: string, engineTrackId: string): never {
  throw new LegacyDatabaseRetiredError(`track_alternatives: row of ${engineTrackId}`);
}

function altGroupFailure(action: string, error: AltGroupError): OperationResult {
  const category = error.code === 'TRACK_NOT_FOUND' ? 'track_not_found' : 'unsupported_value';
  const remediation = mkRemediation(category, { reason: error.message });
  return {
    success: false,
    action,
    message: error.message,
    error: error.code,
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

export const track_alternatives: ToolDefinition = {
  name: 'track_alternatives',
  cli: {
    command: 'track alternatives',
    examples: [
      'sas run track_alternatives -p action=group -p tracks=\'["Lead","Lead Alt"]\'',
      'sas run track_alternatives -p action=ungroup -p track=Lead',
      'sas run track_alternatives -p action=pin -p track=Lead',
      'sas run track_alternatives -p action=status',
    ],
  },
  description: `Manage alt-track groups: mark tracks as interchangeable ALTERNATIVES of one part (equally good variants — e.g. two Lead synths with different presets) that must never play simultaneously. During loop-a playback the members rotate round-robin, one per loop cycle; the arranger staggers them across the arrangement for variety. Several tracks can form one UNIT (same rotation slot) that sounds TOGETHER as a single alternative — how a multi-sound drum fill rotates as one piece.

WHEN TO USE: User wants track variations that swap instead of stack ("make these two leads alternate", "this pad is an alternative to that one", "stop rotating while I tweak" → pin). 'status' reports the active scene's groups, rotation actives (activeOrder = the unit playing now), and pins.
WHEN NOT TO USE: To silence a track permanently, use dsl_track_mute. To blend two tracks simultaneously, just leave them ungrouped. Groups are same-panel only (v1) — tracks owned by different panels cannot be grouped. Drum fills are easier to manage through plugin:@signalsandsorcery/drum-generator:drum_fills, which groups its units for you.
INPUTS: action="group" with tracks=["Lead","Lead Alt"] (≥2 selectors, same scene + same panel) OR units=[["Fill kick","Fill tom"],["Fill snare"]] (each inner array = one unit that plays together; mutually exclusive with tracks) | action="ungroup" with track="Lead" and optional scope="unit" (remove the track's whole unit instead of just the track) | action="pin"/"unpin" with track="Lead" (one selector; pin holds the current member while the full mix plays; any solo also pauses rotation) | action="status".
OUTPUTS: success → { changes: { groupId, members | pinned | groups }, events: [track:alt-group-changed] }. status groups carry activeOrder + per-member order (members sharing an order are one unit). Failure → remediation envelope (track_not_found / unsupported_value for cross-scene, cross-panel, spanning-two-groups, duplicate-track, or unit-spanning-orders inputs).`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['group', 'ungroup', 'pin', 'unpin', 'status'],
        description:
          'group = form/extend an alternatives group; ungroup = remove one member (singleton remainders dissolve); pin/unpin = hold/release the rotation on the member\'s group; status = report the scene\'s groups.',
      },
      tracks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'For action=group: ≥2 track selectors (name, engine id, or role) — all in one scene, all owned by the same panel. Mutually exclusive with units.',
      },
      units: {
        type: 'array',
        items: { type: 'array', items: { type: 'string' } },
        description:
          'For action=group: unit form — each inner array of track selectors is one UNIT that sounds together as a single alternative (a multi-sound drum fill). Mutually exclusive with tracks.',
      },
      track: {
        type: 'string',
        description: 'For ungroup/pin/unpin: one track selector identifying the member (and thereby its group/unit).',
      },
      scope: {
        type: 'string',
        enum: ['track', 'unit'],
        description:
          "For action=ungroup: 'track' (default) removes just this member; 'unit' removes every member sharing its rotation slot.",
      },
    },
    required: ['action'],
  },
  async handler(params): Promise<OperationResult> {
    const action = params.action as AltAction;
    const projectCheck = await requireProjectAsync('track_alternatives');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;

    try {
      if (action === 'group') {
        const selectors = params.tracks as string[] | undefined;
        const unitSelectors = params.units as string[][] | undefined;
        if (Array.isArray(selectors) && Array.isArray(unitSelectors)) {
          const remediation = mkRemediation('unsupported_value', {
            reason: 'Pass tracks=[...] OR units=[[...],[...]] — not both',
          });
          return {
            success: false,
            action: 'track_alternatives',
            message: 'tracks and units are mutually exclusive',
            remediation,
            suggestion: remediationToSuggestion(remediation),
          };
        }
        const usingUnits = Array.isArray(unitSelectors);
        if (usingUnits) {
          const shapeOk =
            unitSelectors.length >= 2 &&
            unitSelectors.every(
              (u) => Array.isArray(u) && u.length >= 1 && u.every((sel) => typeof sel === 'string')
            );
          if (!shapeOk) {
            const remediation = mkRemediation('unsupported_value', {
              reason:
                'action=group with units needs ≥2 inner arrays, each with ≥1 track selector (an inner array = one unit that plays together)',
            });
            return {
              success: false,
              action: 'track_alternatives',
              message: 'Provide at least 2 units to group as alternatives',
              remediation,
              suggestion: remediationToSuggestion(remediation),
            };
          }
        } else if (!Array.isArray(selectors) || selectors.length < 2) {
          const remediation = mkRemediation('unsupported_value', {
            reason: 'action=group needs tracks=[...] with at least 2 track selectors',
          });
          return {
            success: false,
            action: 'track_alternatives',
            message: 'Provide at least 2 tracks to group as alternatives',
            remediation,
            suggestion: remediationToSuggestion(remediation),
          };
        }

        const resolveMember = async (
          selector: string
        ): Promise<ResolvedMember | { errorResult: OperationResult }> => {
          const check = await findTrackBySelector(selector, 'track_alternatives');
          if (!check.ok) return { errorResult: check.errorResult };
          return lookupDbRow(projectId, check.trackId);
        };

        // Resolve selectors, preserving the unit shape for the service call.
        const members: ResolvedMember[] = [];
        const serviceMembers: AltUnitInput[] = [];
        if (usingUnits) {
          for (const unit of unitSelectors) {
            const unitDbIds: string[] = [];
            for (const selector of unit) {
              const resolved = await resolveMember(selector);
              if ('errorResult' in resolved) return resolved.errorResult;
              members.push(resolved);
              unitDbIds.push(resolved.dbId);
            }
            serviceMembers.push(unitDbIds);
          }
        } else {
          for (const selector of selectors!) {
            const resolved = await resolveMember(selector);
            if ('errorResult' in resolved) return resolved.errorResult;
            members.push(resolved);
            serviceMembers.push(resolved.dbId);
          }
        }

        // Unreachable: the first member's row refuses (lookupDbRow).
        throw new LegacyDatabaseRetiredError(`track_alternatives: group of ${members.length + serviceMembers.length} members`);
      }

      if (action === 'ungroup' || action === 'pin' || action === 'unpin') {
        const selector = params.track as string | undefined;
        if (!selector) {
          const remediation = mkRemediation('unsupported_value', {
            reason: `action=${action} needs track=<selector>`,
          });
          return {
            success: false,
            action: 'track_alternatives',
            message: `Provide the member track for ${action}`,
            remediation,
            suggestion: remediationToSuggestion(remediation),
          };
        }
        const check = await findTrackBySelector(selector, 'track_alternatives');
        if (!check.ok) return check.errorResult;
        return lookupDbRow(projectId, check.trackId);
      }

      // status: the scenes' groups were the retired music DB's (D-672).
      throw new LegacyDatabaseRetiredError('track_alternatives: status');
    } catch (error: unknown) {
      if (error instanceof AltGroupError) {
        return altGroupFailure('track_alternatives', error);
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_alternatives', message: 'Alt-group operation failed', error: msg };
    }
  },
};

export const trackAlternativesTools: ToolDefinition[] = [track_alternatives];
