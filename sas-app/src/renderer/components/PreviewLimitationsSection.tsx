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
  WEB_LIMITATIONS,
  type PreviewLimitation,
} from '../../shared/preview/preview-limitations';
import packageJson from '../../../package.json';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { runTool } from '../utils/run-tool';

type Item = Pick<PreviewLimitation, 'id' | 'kind' | 'title' | 'text' | 'now'>;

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
  const onWeb = isBrowserShimActive(window.electronAPI);
  const items: ReadonlyArray<Omit<Item, 'kind'> & { kind: string }> = onWeb ? WEB_LIMITATIONS : inAppPreviewLimitations();
  // The system this app runs on. The Web app names none: a browser tab has no system to require.
  const platform = onWeb ? undefined : window.electronAPI?.setup?.platform;
  const notYet = [...items.filter((item) => item.kind === 'not-yet'), ...(onWeb ? [] : missing)];
  const removed = items.filter((item) => item.kind === (onWeb ? 'not-planned' : 'removed'));
  return (
    <div className="space-y-3" data-testid="preview-limitations">
      <p className="text-xs text-sas-muted leading-relaxed">
        Version <span data-testid="preview-version" className="text-sas-brass font-mono">{packageJson.version}</span> is a preview of {APP_DISPLAY_NAME} on its own new audio engine. These are not in it yet:
      </p>
      <ul className="space-y-2">
        {notYet.map((item) => (
          <li key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-sas-muted leading-relaxed">
            <span className="font-semibold text-sas-text">{previewLimitationWords(item).title}.</span> {previewLimitationWords(item).text}
          </li>
        ))}
      </ul>
      {removed.length > 0 && (
        <div className="pt-2 border-t border-sas-border/70 space-y-1">
          <p className="text-xs font-mono uppercase tracking-wider text-sas-brass">{onWeb ? 'Not planned' : 'Removed'}</p>
          {removed.map((item) => (
            <p key={item.id} data-testid={`preview-limitation-${item.id}`} className="text-xs text-sas-muted leading-relaxed">
              {previewLimitationWords(item).text}
            </p>
          ))}
        </div>
      )}
      <div className="pt-2 border-t border-sas-border/70 space-y-1">
        {platform !== undefined && (
          <p className="text-xs text-sas-muted" data-testid="preview-requirement">Requires {previewRequirement(platform)}.</p>
        )}
        <p className="text-xs text-sas-muted" data-testid="preview-provenance">{PROVENANCE_DISCLOSURE}</p>
      </div>
    </div>
  );
}

export default PreviewLimitationsSection;
