/**
 * S-903 (D-721, Steve: "Offer normally"): the in-app update notice. 5.x and later apps are offered a new version like
 * any update; when the manifest names the version's release notes (downloads.json `releaseNotesUrl`), the notice
 * carries a "Release notes" link that opens them in the browser. No link when the manifest has none (older manifests).
 */
import type { ToastOptions } from '../types/toast';
import type { UpdateAvailablePayload } from '../../shared/types/update-checker.types';

export function updateNoticeToast(payload: UpdateAvailablePayload, openExternal: (url: string) => void): ToastOptions {
  return {
    type: 'info',
    title: 'Update Available',
    message: `Version ${payload.latestVersion} is available (you have ${payload.currentVersion}).`,
    duration: 0,
    action: { label: 'Download', onClick: () => openExternal(payload.downloadUrl) },
    ...(payload.releaseNotesUrl
      ? { secondaryAction: { label: 'Release notes', onClick: () => openExternal(payload.releaseNotesUrl as string) } }
      : {}),
  };
}
