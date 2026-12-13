/**
 * Freshness banner copy — ONE place that decides what the banner above the
 * draft controls says, so the words match where the user actually is.
 *
 * Standalone (phone / browser): the only way to update the cloud copy is
 * the desktop app, so the copy points there.
 *
 * Embedded in the desktop app: the SYNC button is in the host's bar two
 * inches above this banner. Saying "push from the desktop app" to someone
 * who IS in the desktop app reads as a dead end — so the copy names the
 * button instead, and while the host reports a sync in flight the banner
 * mirrors its progress rather than still asking for one.
 *
 * Pure: no React, no DOM — tested on its own.
 */
import type { FreshnessReport } from '@signalsandsorcery/arranger-contract';

import type { HostSyncState } from './hostSync';

export type FreshnessTone = 'stale' | 'never_pushed' | 'unknown' | 'syncing' | 'failed';

export interface FreshnessBannerCopy {
  text: string;
  /** Drives the banner's CSS class. */
  tone: FreshnessTone;
  /** True while the host is rendering — the banner shows a busy indicator. */
  busy: boolean;
}

export interface FreshnessCopyContext {
  /** Running inside the desktop app's ArrangerPanel iframe. */
  embedded: boolean;
  /** Latest 'sas-arranger:sync-state' from the host; null when never heard. */
  hostSync: HostSyncState | null;
}

const MAX_NAMED_LAYERS = 3;

function changedLayerSummary(freshness: FreshnessReport): string {
  const total = freshness.changed.length + freshness.added.length + freshness.removed.length;
  const named =
    freshness.changed.length > 0
      ? ` (${freshness.changed
          .map((layer) => layer.name ?? layer.track_id)
          .slice(0, MAX_NAMED_LAYERS)
          .join(', ')}${freshness.changed.length > MAX_NAMED_LAYERS ? '…' : ''})`
      : '';
  return `${total} layer(s) changed since the last sync${named}`;
}

export function freshnessBannerCopy(
  freshness: FreshnessReport,
  context: FreshnessCopyContext
): FreshnessBannerCopy | null {
  if (!context.embedded) {
    if (freshness.state === 'in_sync') return null;
    if (freshness.state === 'stale') {
      return {
        text: `${changedLayerSummary(freshness)} — open the app on your Mac and press SYNC to update.`,
        tone: 'stale',
        busy: false,
      };
    }
    if (freshness.state === 'never_pushed') {
      return {
        text: 'This project has not been synced to the cloud yet — open it in the desktop app and press SYNC.',
        tone: 'never_pushed',
        busy: false,
      };
    }
    return {
      text: 'Freshness unknown — sync again from the desktop app to enable per-layer tracking.',
      tone: 'unknown',
      busy: false,
    };
  }

  // Embedded: the host's SYNC button is right above us. A sync in flight
  // outranks whatever the (possibly lagging) freshness report says — the
  // user just pressed the button; tell them it's working, not to press it.
  const phase = context.hostSync?.phase ?? 'idle';
  const hostMessage = context.hostSync?.message ?? null;
  if (phase === 'running') {
    return {
      text: `Syncing from the app — ${hostMessage ?? 'rendering changed layers…'}`,
      tone: 'syncing',
      busy: true,
    };
  }
  if (phase === 'failed') {
    return {
      text: `The last sync failed${hostMessage ? `: ${hostMessage}` : ''} — press SYNC in the bar above to retry.`,
      tone: 'failed',
      busy: false,
    };
  }
  if (phase === 'blocked') {
    return {
      text: `${hostMessage ?? 'Sync is blocked'} — then press SYNC in the bar above.`,
      tone: 'failed',
      busy: false,
    };
  }

  if (freshness.state === 'in_sync') return null;
  // 'armed' = the user pressed SYNC once; the host is asking for a second
  // press to confirm. Finish the sentence for them.
  const call = phase === 'armed' ? 'press CONFIRM SYNC in the bar above' : 'press SYNC in the bar above';
  if (freshness.state === 'stale') {
    return {
      text: `${changedLayerSummary(freshness)} — ${call} to update.`,
      tone: 'stale',
      busy: false,
    };
  }
  if (freshness.state === 'never_pushed') {
    return {
      text: `This project has not been synced to the arranger yet — ${call} to render and upload its layers.`,
      tone: 'never_pushed',
      busy: false,
    };
  }
  return {
    text: `Freshness unknown — ${call} to enable per-layer tracking.`,
    tone: 'unknown',
    busy: false,
  };
}

/**
 * Why "New draft" is disabled, or null when it is allowed. A draft is
 * arranged FROM the latest sealed bundle, so a project that has never been
 * synced has nothing to arrange — the gateway would 409 (no_sealed_bundle).
 * Disable the button and say why, in the same voice as the banner, instead
 * of letting a click go nowhere.
 */
export function newDraftBlockedReason(
  freshness: FreshnessReport,
  context: Pick<FreshnessCopyContext, 'embedded'>
): string | null {
  if (freshness.state !== 'never_pushed') return null;
  return context.embedded
    ? 'Nothing to arrange yet — press SYNC in the bar above first.'
    : 'Nothing to arrange yet — sync this project from the desktop app first.';
}
