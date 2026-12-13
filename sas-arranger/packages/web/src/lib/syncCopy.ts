/** The one-line sync indicator for a desktop arrangement (plan §5.3 "Status (unobtrusive)"). Pure, tested. */
import type { SyncSnapshot } from './syncSession';

export interface SyncCopy {
  tone: 'ok' | 'busy' | 'warn' | 'error';
  text: string;
}

export function syncCopy(snapshot: Pick<SyncSnapshot, 'status' | 'pending' | 'baseDraftId'> | null, opts: { versionMismatch?: boolean } = {}): SyncCopy {
  if (opts.versionMismatch) return { tone: 'error', text: 'Update required — this page runs an older arranger than the server. Reload to edit.' };
  if (!snapshot) return { tone: 'busy', text: 'Loading the arrangement…' };
  const n = snapshot.pending.length;
  switch (snapshot.status) {
    case 'synced':
      return { tone: 'ok', text: `Synced · #${snapshot.baseDraftId.slice(0, 8)}` };
    case 'pending':
      return { tone: 'busy', text: `${n} change${n === 1 ? '' : 's'} not synced yet…` };
    case 'saving':
      return { tone: 'busy', text: 'Syncing…' };
    case 'offline':
      return { tone: 'warn', text: `Offline — ${n} change${n === 1 ? '' : 's'} queued` };
    case 'retrying':
      return { tone: 'warn', text: `The server is busy — retrying (${n} change${n === 1 ? '' : 's'} queued)` };
    case 'update_required':
      return { tone: 'error', text: 'Update required — reload the page to keep editing.' };
  }
}
