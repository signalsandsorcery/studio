/**
 * panel-core group seam (Phase 1 of the generator-panel-core extraction).
 *
 * Imports the SDK SOURCE (precedent: src/shared/transition/__tests__/
 * sdk-parity.test.ts) and pins the generic multi-track group seam that the
 * bass plugin's voice groups ride:
 *
 *  - parseTrackGroups over `track:<dbId>:<metaKey>` keys
 *  - crossfade EQUIVALENCE: the generic parser over `track:*:crossfade` keys
 *    groups identically to the dedicated parseCrossfadePairs
 *  - resolveTrackGroups: default all-members completeness (crossfade rule),
 *    custom isComplete (bass anchor rule), member exclusion sets, stale-member
 *    reporting, and the project-reopen fixture (same dbIds, FRESH engine ids —
 *    groups must survive because resolution is dbId-based)
 */

import {
  parseTrackGroups,
  resolveTrackGroups,
  type GroupParseSpec,
} from '../../../sas-plugin-sdk/src/panel-core/group-meta';
import {
  parseCrossfadePairs,
  asCrossfadeMeta,
  type CrossfadeMeta,
} from '../../../sas-plugin-sdk/src/crossfade-meta';
import { trackDataKey } from '../../../sas-plugin-sdk/src/panel-core/panel-helpers';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakeVoiceMeta {
  groupId: string;
  voiceIndex: number;
  partition: string;
}

const voiceSpec: GroupParseSpec<FakeVoiceMeta> = {
  metaKey: 'bassVoice',
  asMeta: (val: unknown): FakeVoiceMeta | null => {
    if (!val || typeof val !== 'object') return null;
    const m = val as Partial<FakeVoiceMeta>;
    if (typeof m.groupId !== 'string' || typeof m.voiceIndex !== 'number') return null;
    return { groupId: m.groupId, voiceIndex: m.voiceIndex, partition: m.partition ?? 'single' };
  },
  groupIdOf: (m) => m.groupId,
  sortMembers: (a, b) => a.meta.voiceIndex - b.meta.voiceIndex,
};

interface FakeTrack {
  id: string;
  dbId: string;
}

const getDbId = (t: FakeTrack): string => t.dbId;

function voiceKey(dbId: string): string {
  return trackDataKey(dbId, 'bassVoice');
}

const threeVoiceSceneData: Record<string, unknown> = {
  // Deliberately out of voiceIndex order to exercise sortMembers.
  [voiceKey('db-v2')]: { groupId: 'db-v0', voiceIndex: 2, partition: 'offbeats-16th' },
  [voiceKey('db-v0')]: { groupId: 'db-v0', voiceIndex: 0, partition: 'downbeats' },
  [voiceKey('db-v1')]: { groupId: 'db-v0', voiceIndex: 1, partition: 'offbeats-8th' },
  // Unrelated keys must be ignored.
  'track:db-v0:prompt': 'disco octave bass',
  'track:db-x:crossfade': { groupId: 'g', slot: 'origin', partnerDbId: 'db-y' },
  garbage: 42,
  [voiceKey('db-bad')]: { nope: true },
};

// ---------------------------------------------------------------------------
// parseTrackGroups
// ---------------------------------------------------------------------------

describe('parseTrackGroups', () => {
  it('assembles one group from per-member keys, sorted by voiceIndex, ignoring foreign keys', () => {
    const groups = parseTrackGroups(threeVoiceSceneData, voiceSpec);
    expect(groups).toHaveLength(1);
    expect(groups[0].groupId).toBe('db-v0');
    expect(groups[0].members.map((m) => m.dbId)).toEqual(['db-v0', 'db-v1', 'db-v2']);
    expect(groups[0].members.map((m) => m.meta.partition)).toEqual([
      'downbeats',
      'offbeats-8th',
      'offbeats-16th',
    ]);
  });

  it('assembles multiple independent groups', () => {
    const data: Record<string, unknown> = {
      [voiceKey('a0')]: { groupId: 'a0', voiceIndex: 0, partition: 'low' },
      [voiceKey('a1')]: { groupId: 'a0', voiceIndex: 1, partition: 'high' },
      [voiceKey('b0')]: { groupId: 'b0', voiceIndex: 0, partition: 'single' },
    };
    const groups = parseTrackGroups(data, voiceSpec);
    expect(groups).toHaveLength(2);
    const byId = new Map(groups.map((g) => [g.groupId, g]));
    expect(byId.get('a0')!.members).toHaveLength(2);
    expect(byId.get('b0')!.members).toHaveLength(1);
  });

  it('groups crossfade metas identically to parseCrossfadePairs (equivalence)', () => {
    const originMeta: CrossfadeMeta = {
      groupId: 'top-db',
      slot: 'origin',
      partnerDbId: 'bottom-db',
      sourceTrackDbId: 'src-o',
      sourceSceneId: 'sA',
      sourceName: 'Bass A',
      soundLabel: 'Sub',
      sliderPos: 0.4,
    };
    const targetMeta: CrossfadeMeta = {
      groupId: 'top-db',
      slot: 'target',
      partnerDbId: 'top-db',
      sourceTrackDbId: 'src-t',
      sourceSceneId: 'sB',
      sourceName: 'Bass B',
      soundLabel: 'Reese',
      sliderPos: 0.4,
    };
    const sceneData: Record<string, unknown> = {
      'track:top-db:crossfade': originMeta,
      'track:bottom-db:crossfade': targetMeta,
      // A half pair that parseCrossfadePairs drops (target missing).
      'track:lone-db:crossfade': { ...originMeta, groupId: 'lone-group', partnerDbId: 'gone' },
    };

    const crossfadeSpec: GroupParseSpec<CrossfadeMeta> = {
      metaKey: 'crossfade',
      asMeta: asCrossfadeMeta,
      groupIdOf: (m) => m.groupId,
      sortMembers: (a, b) => (a.meta.slot === 'origin' ? -1 : 1) - (b.meta.slot === 'origin' ? -1 : 1),
    };
    const generic = parseTrackGroups(sceneData, crossfadeSpec);
    const dedicated = parseCrossfadePairs(sceneData);

    // Dedicated parser: only the COMPLETE pair.
    expect(dedicated).toHaveLength(1);
    expect(dedicated[0].originDbId).toBe('top-db');
    expect(dedicated[0].targetDbId).toBe('bottom-db');

    // Generic parser: both groups parsed; completeness is resolution-time
    // policy. The complete group's membership matches the dedicated pair.
    const byId = new Map(generic.map((g) => [g.groupId, g]));
    expect(byId.get('top-db')!.members.map((m) => m.dbId)).toEqual(['top-db', 'bottom-db']);
    expect(byId.get('top-db')!.members.map((m) => m.meta.slot)).toEqual(['origin', 'target']);
    expect(byId.get('lone-group')!.members).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// resolveTrackGroups
// ---------------------------------------------------------------------------

describe('resolveTrackGroups', () => {
  const parsed = parseTrackGroups(threeVoiceSceneData, voiceSpec);

  it('resolves complete groups and excludes members', () => {
    const tracks: FakeTrack[] = [
      { id: 'eng-1', dbId: 'db-v0' },
      { id: 'eng-2', dbId: 'db-v1' },
      { id: 'eng-3', dbId: 'db-v2' },
      { id: 'eng-4', dbId: 'db-unrelated' },
    ];
    const { resolved, memberDbIds, staleMemberDbIds } = resolveTrackGroups(parsed, tracks, getDbId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].members.map((m) => m.track.id)).toEqual(['eng-1', 'eng-2', 'eng-3']);
    expect([...memberDbIds].sort()).toEqual(['db-v0', 'db-v1', 'db-v2']);
    expect(memberDbIds.has('db-unrelated')).toBe(false);
    expect(staleMemberDbIds).toEqual([]);
  });

  it('default completeness: a missing member degrades the whole group (crossfade rule)', () => {
    const tracks: FakeTrack[] = [
      { id: 'eng-1', dbId: 'db-v0' },
      { id: 'eng-3', dbId: 'db-v2' }, // db-v1 deleted out-of-band
    ];
    const { resolved, memberDbIds, staleMemberDbIds } = resolveTrackGroups(parsed, tracks, getDbId);
    expect(resolved).toHaveLength(0);
    expect(memberDbIds.size).toBe(0); // survivors render as normal rows
    expect(staleMemberDbIds).toEqual(['db-v1']);
  });

  it('custom isComplete: bass anchor rule keeps a thinner group alive', () => {
    const tracks: FakeTrack[] = [
      { id: 'eng-1', dbId: 'db-v0' },
      { id: 'eng-3', dbId: 'db-v2' },
    ];
    const { resolved, memberDbIds } = resolveTrackGroups(parsed, tracks, getDbId, {
      isComplete: (g) => g.members.some((m) => m.meta.voiceIndex === 0),
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0].members.map((m) => m.dbId)).toEqual(['db-v0', 'db-v2']);
    expect(memberDbIds.has('db-v2')).toBe(true);
  });

  it('custom isComplete: anchor missing → group degrades to normal rows', () => {
    const tracks: FakeTrack[] = [
      { id: 'eng-2', dbId: 'db-v1' },
      { id: 'eng-3', dbId: 'db-v2' },
    ];
    const { resolved, memberDbIds, staleMemberDbIds } = resolveTrackGroups(parsed, tracks, getDbId, {
      isComplete: (g) => g.members.some((m) => m.meta.voiceIndex === 0),
    });
    expect(resolved).toHaveLength(0);
    expect(memberDbIds.size).toBe(0);
    expect(staleMemberDbIds).toEqual(['db-v0']);
  });

  it('project reopen: same dbIds with FRESH engine ids keep the group intact', () => {
    const reopened: FakeTrack[] = [
      { id: 'eng-NEW-9', dbId: 'db-v0' },
      { id: 'eng-NEW-7', dbId: 'db-v1' },
      { id: 'eng-NEW-8', dbId: 'db-v2' },
    ];
    const { resolved } = resolveTrackGroups(parsed, reopened, getDbId);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].members.map((m) => m.track.id)).toEqual(['eng-NEW-9', 'eng-NEW-7', 'eng-NEW-8']);
  });

  it('a group whose every member is gone disappears entirely', () => {
    const { resolved, memberDbIds, staleMemberDbIds } = resolveTrackGroups(parsed, [], getDbId);
    expect(resolved).toHaveLength(0);
    expect(memberDbIds.size).toBe(0);
    expect(staleMemberDbIds.sort()).toEqual(['db-v0', 'db-v1', 'db-v2']);
  });
});
