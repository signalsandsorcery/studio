/**
 * @jest-environment node
 *
 * S-866 (E03 recording, app:core-notices <- core:notices): the recording store's two project notices.
 *
 * - `recStoreAutoResolved {items}` (rec_store.rs): what the store's open settled by itself. Informational: one log
 *   line, no banner; nothing recorded is removed and nothing is left to do.
 * - `captureHashMismatch {sid, chunkIndex, clipId, blobSha, captureHash}` (attach.rs `on_hash`): a clip attached from a
 *   recorded chunk holds different audio. A warning in plain words: no hashes, ids or wire names.
 * - `recordedClipsRemoved {clips}` (freeze.rs, 8.3 / K1-L5): a freeze swap removed recorded clips; their takes are
 *   pending again in the store. Told as info, counting the clips.
 */
import { describe, expect, it } from '@jest/globals';
import { INFORMATIONAL_NOTICE_REASONS, noticeBanner } from '../core-project-notices';
import { ENGINE_NOTICE_KINDS, PLAYBACK_NOTICE_KINDS, isEngineNotice } from '../core-playback-notices';
import type { CoreProjectNotice } from '../core-project-state';

const SID = '0123456789abcdef0123456789abcdef';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('S-866: the recording store notices', () => {
  it('recStoreAutoResolved is informational, with a reason, and routed as a project notice', () => {
    const n: CoreProjectNotice = { kind: 'recStoreAutoResolved', items: [{ kind: 'tempQuarantined', name: 'x.tmp' }, { kind: 'retiredRecordDeleted', sid: SID }] };
    expect(INFORMATIONAL_NOTICE_REASONS.recStoreAutoResolved.length).toBeGreaterThan(20);
    expect(noticeBanner(n)).toBeNull();
    expect(isEngineNotice(n)).toBe(false);
    expect(ENGINE_NOTICE_KINDS.has(n.kind) || PLAYBACK_NOTICE_KINDS.has(n.kind)).toBe(false);
  });

  it('captureHashMismatch warns in plain words, naming the part, never its hashes or ids', () => {
    const n: CoreProjectNotice = { kind: 'captureHashMismatch', sid: SID, chunkIndex: 2, clipId: '0b5e0000-0000-4000-8000-00000000c001', blobSha: SHA_A, captureHash: SHA_B };
    const b = noticeBanner(n);
    expect(b).toMatchObject({ severity: 'warning', title: "A recorded clip doesn't match its recording", sticky: false });
    expect(b?.message).toContain('(part 2)');
    expect(b?.message).toContain('The clip plays as it is.');
    for (const leak of [SID, SHA_A, SHA_B, n.clipId as string, 'captureHash', 'chunkIndex', 'acceptHashMismatch', 'recording_', '—']) expect(b?.message).not.toContain(leak);
    expect(noticeBanner({ ...n, chunkIndex: undefined })?.message).not.toContain('(part');
    expect(isEngineNotice(n)).toBe(false);
  });

  it('recordedClipsRemoved counts the clips and says the recordings are kept', () => {
    const clip = (i: number): Record<string, unknown> => ({ sid: SID, chunkIndex: i, clipId: `0b5e0000-0000-4000-8000-00000000c00${i}` });
    const two = noticeBanner({ kind: 'recordedClipsRemoved', clips: [clip(1), clip(2)] });
    expect(two).toMatchObject({ severity: 'info', title: 'Recorded clips frozen', sticky: false });
    expect(two?.message).toContain('replaced 2 recorded clips');
    expect(two?.message).toContain('recordings are kept');
    expect(noticeBanner({ kind: 'recordedClipsRemoved', clips: [clip(1)] })?.message).toContain('replaced 1 recorded clip with');
    for (const leak of [SID, 'clipId', 'chunkIndex', '0b5e0000']) expect(two?.message).not.toContain(leak);
    expect(isEngineNotice({ kind: 'recordedClipsRemoved', clips: [] })).toBe(false);
  });
});
