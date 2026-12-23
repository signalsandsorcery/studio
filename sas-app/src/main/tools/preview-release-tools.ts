/**
 * S-871 P12 (D-671, D-714, D-499): the headless door to the preview list. `app_preview_limitations` answers what the
 * 6.0.0 preview does not do yet, from the one list the app's Settings and the release notes read
 * (src/shared/preview/preview-limitations.ts). Read-only, no project needed, the same on every surface (HTTP, MCP,
 * chat, the CLIs).
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { previewLimitationsReport } from '../../shared/preview/preview-limitations';
import { packageAbout } from '../services/package-about';

export const app_preview_limitations: ToolDefinition = {
  name: 'app_preview_limitations',
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: { command: 'about limitations', examples: ['sas about limitations', 'sas run app_preview_limitations'] },
  description: `List what this preview release of the app does not do yet (some recording features, the arranger cloud, output routing beyond outputs 1-2, ...), with the platform, the licence and the provenance note. The same list the app shows in Settings, in the same words.

WHEN TO USE: a tool answered unsupported_in_core_project and the user asks why or when; "what doesn't this version do?"; before promising a feature.
INPUTS: none.
OUTPUTS: success → { changes: { version, platform, licence, provenance, releaseNotesFile, items: [{ id, kind ('not-yet' | 'removed' | 'known-issue'), title, text, inApp, tools, routedRefusals?, hostMethods? }] } }. A refusal that names changes.previewLimitation = <id> is the item with that id.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const { StemSplitterInstallerService } = await import('../services/stem-splitter-installer');
    const report = previewLimitationsReport(packageAbout(), { stemSplitter: StemSplitterInstallerService.isIncluded() }, process.platform);
    const notYet = report.items.filter((item) => item.kind === 'not-yet').map((item) => item.title.toLowerCase());
    return {
      success: true,
      action: 'app_preview_limitations',
      message: `The ${report.version} preview does not do these yet: ${notYet.join('; ')}.`,
      changes: { ...report },
    };
  },
};

/**
 * S-903 (D-721, D-499): the headless door to the in-app update notice. What the last update check saw: the version
 * offered, its download and, when the manifest names them, its release notes (`releaseNotesUrl`). Never fetches.
 */
export const app_update_status: ToolDefinition = {
  name: 'app_update_status',
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: { command: 'about update', examples: ['sas about update', 'sas run app_update_status'] },
  description: `Read what the app's update check last saw: the running version, whether a newer version is on offer (the in-app "Update Available" notice), its download link and its release notes link. Read-only; it does not contact the network (the app checks at most once a day on its own).

WHEN TO USE: "is there an update?", "what changed in the new version?" (open or quote changes.offer.releaseNotesUrl).
INPUTS: none.
OUTPUTS: success → { changes: { currentVersion, lastCheckedAt (ms or null), offer: null | { currentVersion, latestVersion, downloadUrl, releaseNotesUrl? }, dismissedVersion (or null) } }. releaseNotesUrl is absent when the release published no notes.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const { getUpdateStatus } = await import('../services/update-checker');
    const status = getUpdateStatus();
    const offer = status.offer;
    return {
      success: true,
      action: 'app_update_status',
      message: offer
        ? `Version ${offer.latestVersion} is available (this is ${status.currentVersion}).${offer.releaseNotesUrl ? ` Release notes: ${offer.releaseNotesUrl}` : ''}`
        : `No update on offer (this is ${status.currentVersion}).`,
      changes: { ...status },
    };
  },
};

export const previewReleaseTools: ToolDefinition[] = [app_preview_limitations, app_update_status];
