/**
 * Freshness banner copy (Steve 2026-08-28: "the user doesn't know this is
 * embedded … there is a button two inches above that says sync — these
 * messages should be context aware and co-ordinated").
 *
 * Pinned here:
 *  - standalone copy still points at the desktop app (the phone has no
 *    SYNC button);
 *  - embedded copy names the SYNC button in the bar above, never "push
 *    from the desktop app";
 *  - a running host sync outranks the freshness report and mirrors the
 *    host's progress text;
 *  - the two-press arm state is mirrored ("press CONFIRM SYNC");
 *  - in_sync with an idle host renders nothing.
 */
import { describe, expect, it } from 'vitest';
import type { FreshnessReport } from '@signalsandsorcery/arranger-contract';

import { freshnessBannerCopy, newDraftBlockedReason } from '../freshnessCopy';

const report = (
  state: FreshnessReport['state'],
  changed: Array<{ track_id: string; name?: string }> = []
): FreshnessReport => ({
  state,
  changed: changed.map((layer) => ({
    track_id: layer.track_id,
    scene_id: 'scene-1',
    name: layer.name ?? null,
  })),
  added: [],
  removed: [],
  last_sealed_at: null,
});

describe('freshnessBannerCopy — standalone (phone / browser)', () => {
  const ctx = { embedded: false, hostSync: null };

  it('renders nothing when in sync', () => {
    expect(freshnessBannerCopy(report('in_sync'), ctx)).toBeNull();
  });

  it('points a never-pushed project at the desktop app', () => {
    const copy = freshnessBannerCopy(report('never_pushed'), ctx);
    expect(copy?.tone).toBe('never_pushed');
    expect(copy?.text).toMatch(/desktop app/);
    expect(copy?.text).not.toMatch(/bar above/);
  });

  it('names the changed layers and points stale at the app', () => {
    const copy = freshnessBannerCopy(
      report('stale', [{ track_id: 't1', name: 'Kick' }, { track_id: 't2' }]),
      ctx
    );
    expect(copy?.tone).toBe('stale');
    expect(copy?.text).toContain('2 layer(s) changed since the last sync (Kick, t2)');
    expect(copy?.text).toMatch(/open the app on your Mac/);
  });

  it('never mentions the host sync even if one was somehow reported', () => {
    const copy = freshnessBannerCopy(report('stale', [{ track_id: 't1' }]), {
      embedded: false,
      hostSync: { phase: 'running', message: 'rendering…' },
    });
    expect(copy?.busy).toBe(false);
    expect(copy?.text).not.toMatch(/Syncing/);
  });
});

describe('freshnessBannerCopy — embedded in the desktop app', () => {
  const idle = { embedded: true, hostSync: null };

  it('renders nothing when in sync and the host is idle', () => {
    expect(freshnessBannerCopy(report('in_sync'), idle)).toBeNull();
    expect(
      freshnessBannerCopy(report('in_sync'), {
        embedded: true,
        hostSync: { phase: 'idle', message: null },
      })
    ).toBeNull();
  });

  it('tells a never-pushed project to press SYNC in the bar above — not "push from the desktop app"', () => {
    const copy = freshnessBannerCopy(report('never_pushed'), idle);
    expect(copy?.tone).toBe('never_pushed');
    expect(copy?.text).toMatch(/press SYNC in the bar above/);
    expect(copy?.text).not.toMatch(/desktop app/);
  });

  it('tells a stale project to press SYNC above, keeping the changed-layer summary', () => {
    const copy = freshnessBannerCopy(
      report('stale', [
        { track_id: 't1', name: 'Kick' },
        { track_id: 't2', name: 'Bass' },
        { track_id: 't3', name: 'Pad' },
        { track_id: 't4', name: 'Lead' },
      ]),
      idle
    );
    expect(copy?.text).toContain('4 layer(s) changed since the last sync (Kick, Bass, Pad…)');
    expect(copy?.text).toMatch(/press SYNC in the bar above to update/);
    expect(copy?.text).not.toMatch(/your Mac/);
  });

  it('mirrors the host two-press arm state', () => {
    const copy = freshnessBannerCopy(report('never_pushed'), {
      embedded: true,
      hostSync: { phase: 'armed', message: null },
    });
    expect(copy?.text).toMatch(/press CONFIRM SYNC in the bar above/);
  });

  it('a running sync outranks the freshness report and carries the host progress text', () => {
    for (const state of ['never_pushed', 'stale', 'unknown', 'in_sync'] as const) {
      const copy = freshnessBannerCopy(report(state), {
        embedded: true,
        hostSync: { phase: 'running', message: 'rendering 3/12 layers' },
      });
      expect(copy?.tone).toBe('syncing');
      expect(copy?.busy).toBe(true);
      expect(copy?.text).toBe('Syncing from the app — rendering 3/12 layers');
    }
  });

  it('a running sync with no progress text still reads as busy', () => {
    const copy = freshnessBannerCopy(report('stale'), {
      embedded: true,
      hostSync: { phase: 'running', message: null },
    });
    expect(copy?.busy).toBe(true);
    expect(copy?.text).toMatch(/^Syncing from the app — /);
  });

  it('surfaces a failed sync with the retry call-to-action', () => {
    const copy = freshnessBannerCopy(report('stale'), {
      embedded: true,
      hostSync: { phase: 'failed', message: 'render lock held' },
    });
    expect(copy?.tone).toBe('failed');
    expect(copy?.text).toBe(
      'The last sync failed: render lock held — press SYNC in the bar above to retry.'
    );
  });

  it('surfaces a blocked sync with the host reason first', () => {
    const copy = freshnessBannerCopy(report('never_pushed'), {
      embedded: true,
      hostSync: { phase: 'blocked', message: 'Stop playback first — pushing locks the decks.' },
    });
    expect(copy?.tone).toBe('failed');
    expect(copy?.text).toMatch(/^Stop playback first/);
    expect(copy?.text).toMatch(/press SYNC in the bar above/);
  });

  it('unknown freshness asks for a sync above', () => {
    const copy = freshnessBannerCopy(report('unknown'), idle);
    expect(copy?.tone).toBe('unknown');
    expect(copy?.text).toMatch(/press SYNC in the bar above to enable per-layer tracking/);
  });
});

describe('newDraftBlockedReason', () => {
  it('allows drafts whenever a bundle exists, embedded or not', () => {
    for (const state of ['in_sync', 'stale', 'unknown'] as const) {
      expect(newDraftBlockedReason(report(state), { embedded: true })).toBeNull();
      expect(newDraftBlockedReason(report(state), { embedded: false })).toBeNull();
    }
  });

  it('blocks a never-synced project and points at SYNC above when embedded', () => {
    expect(newDraftBlockedReason(report('never_pushed'), { embedded: true })).toBe(
      'Nothing to arrange yet — press SYNC in the bar above first.'
    );
  });

  it('blocks a never-synced project and points at the desktop app when standalone', () => {
    const reason = newDraftBlockedReason(report('never_pushed'), { embedded: false });
    expect(reason).toMatch(/desktop app/);
    expect(reason).not.toMatch(/bar above/);
  });
});
