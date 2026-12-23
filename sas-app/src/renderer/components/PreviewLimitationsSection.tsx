/**
 * S-871 P12 (D-671, D-714): Settings > "What this preview does not do yet" (S-903: retitled), read
 * from the one list the release notes and the `app_preview_limitations` tool read
 * (src/shared/preview/preview-limitations.ts). Low-key on purpose: a collapsed Settings section.
 */
import React, { useEffect, useState } from 'react';
import {
  inAppPreviewLimitations,
  previewLimitationWords,
  previewRequirement,
  PROVENANCE_DISCLOSURE,
  STEM_SEPARATION_NOT_INCLUDED,
  type PreviewLimitation,
} from '../../shared/preview/preview-limitations';
import packageJson from '../../../package.json';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { runTool } from '../utils/run-tool';

type Item = Omit<PreviewLimitation, 'decision'>;

/** What only this copy of the app lacks: the tool knows, because it can look at the files. */
function useMissingFromThisCopy(): Item[] {
  const [items, setItems] = useState<Item[]>([]);
  useEffect(() => {
    let shown = true;
    void runTool('app_preview_limitations')
      .then((answer) => {
        const listed = (answer.changes?.items ?? []) as Array<{ id?: string }>;
        if (shown && listed.some((item) => item.id === STEM_SEPARATION_NOT_INCLUDED.id)) setItems([STEM_SEPARATION_NOT_INCLUDED]);
      })
      .catch(() => undefined); // the fixed list below still shows
    return () => { shown = false; };
  }, []);
  return items;
}

export function PreviewLimitationsSection(): React.ReactElement {
  const missing = useMissingFromThisCopy();
  const items = inAppPreviewLimitations();
  // The system this app runs on. The Web app names none: a browser tab has no system to require.
  const platform = window.electronAPI?.setup?.platform;
  const notYet: Item[] = [...items.filter((item: PreviewLimitation): boolean => item.kind === 'not-yet'), ...missing];
  const removed = items.filter((item: PreviewLimitation): boolean => item.kind === 'removed');
  return (
    <div className="space-y-3" data-testid="preview-limitations">
      <p className="text-xs text-gray-400">
        Version <span data-testid="preview-version">{packageJson.version}</span> is a preview of {APP_DISPLAY_NAME} on its own new audio engine. These are not in it yet:
      </p>
      <ul className="space-y-2">
        {notYet.map((item: Item) => (
          <li key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-gray-300">
            <span className="font-semibold text-gray-100">{previewLimitationWords(item).title}.</span> {previewLimitationWords(item).text}
          </li>
        ))}
      </ul>
      {removed.length > 0 && (
        <div className="pt-2 border-t border-gray-700 space-y-1">
          <p className="text-xs text-gray-400">Removed</p>
          {removed.map((item: PreviewLimitation) => (
            <p key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-gray-300">
              {previewLimitationWords(item).text}
            </p>
          ))}
        </div>
      )}
      <div className="pt-2 border-t border-gray-700 space-y-1">
        {platform !== undefined && (
          <p className="text-xs text-gray-400" data-testid="preview-requirement">Requires {previewRequirement(platform)}.</p>
        )}
        <p className="text-xs text-gray-400" data-testid="preview-provenance">{PROVENANCE_DISCLOSURE}</p>
      </div>
    </div>
  );
}

export default PreviewLimitationsSection;
