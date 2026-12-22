/**
 * S-871 P12 (D-671, D-714): Settings > "What this preview does not do yet" (S-903: retitled), read
 * from the one list the release notes and the `app_preview_limitations` tool read
 * (src/shared/preview/preview-limitations.ts). Low-key on purpose: a collapsed Settings section.
 */
import React from 'react';
import {
  inAppPreviewLimitations,
  PREVIEW_PLATFORM,
  PROVENANCE_DISCLOSURE,
  type PreviewLimitation,
} from '../../shared/preview/preview-limitations';
import packageJson from '../../../package.json';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

export function PreviewLimitationsSection(): React.ReactElement {
  const items = inAppPreviewLimitations();
  const notYet = items.filter((item: PreviewLimitation): boolean => item.kind === 'not-yet');
  const removed = items.filter((item: PreviewLimitation): boolean => item.kind === 'removed');
  return (
    <div className="space-y-3" data-testid="preview-limitations">
      <p className="text-xs text-gray-400">
        Version <span data-testid="preview-version">{packageJson.version}</span> is a preview of {APP_DISPLAY_NAME} on its own new audio engine. These are not in it yet:
      </p>
      <ul className="space-y-2">
        {notYet.map((item: PreviewLimitation) => (
          <li key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-gray-300">
            <span className="font-semibold text-gray-100">{item.title}.</span> {item.text}
          </li>
        ))}
      </ul>
      {removed.length > 0 && (
        <div className="pt-2 border-t border-gray-700 space-y-1">
          <p className="text-xs text-gray-400">Removed</p>
          {removed.map((item: PreviewLimitation) => (
            <p key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-gray-300">
              {item.text}
            </p>
          ))}
        </div>
      )}
      <div className="pt-2 border-t border-gray-700 space-y-1">
        <p className="text-xs text-gray-400">Requires {PREVIEW_PLATFORM}.</p>
        <p className="text-xs text-gray-400" data-testid="preview-provenance">{PROVENANCE_DISCLOSURE}</p>
      </div>
    </div>
  );
}

export default PreviewLimitationsSection;
