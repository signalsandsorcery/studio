/**
 * MissingPluginAccordionSection
 *
 * Placeholder section rendered alongside installed-plugin accordion sections
 * when a project references a generator plugin that isn't registered on
 * this machine. Keeps the plugin's slot visible (so users aren't confused
 * by silently missing controls) and surfaces what's needed to restore it.
 */

import React from 'react';
import { AccordionSection } from './AccordionSection';

export interface MissingPluginAccordionSectionProps {
  pluginId: string;
  affectedTrackCount: number;
  requiresRuntime: boolean;
  isExpanded: boolean;
  onToggle: (sectionId: string) => void;
  /** Optional install affordance — e.g. open the plugin marketplace. */
  onInstall?: () => void;
  /** Optional dismiss — suppress this card until next project open. */
  onDismiss?: () => void;
}

export function MissingPluginAccordionSection({
  pluginId,
  affectedTrackCount,
  requiresRuntime,
  isExpanded,
  onToggle,
  onInstall,
  onDismiss,
}: MissingPluginAccordionSectionProps): React.ReactElement {
  const subtitle = requiresRuntime
    ? `${affectedTrackCount} track${affectedTrackCount === 1 ? '' : 's'} · muted (requires plugin)`
    : `${affectedTrackCount} track${affectedTrackCount === 1 ? '' : 's'} · read-only`;

  return (
    <AccordionSection
      id={`missing:${pluginId}`}
      title={pluginId}
      isExpanded={isExpanded}
      onToggle={onToggle}
      subtitle={subtitle}
      testId={`missing-plugin-section-${pluginId}`}
    >
      <div
        data-testid={`missing-plugin-card-${pluginId}`}
        className="m-2 rounded-md border border-amber-700/60 bg-amber-900/10 p-3 text-sm text-amber-200"
      >
        <p className="font-medium">Plugin not installed</p>
        <p className="mt-1 text-xs text-amber-300/80">
          {requiresRuntime
            ? 'This plugin generates audio live. Its tracks have been muted until it is installed.'
            : 'Existing content keeps playing. Regeneration and plugin controls are unavailable until it is installed.'}
        </p>
        <div className="mt-2 flex gap-2">
          {onInstall && (
            <button
              type="button"
              className="text-xs rounded bg-amber-700/70 px-2 py-1 text-amber-50 hover:bg-amber-600/80"
              onClick={onInstall}
            >
              Install
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              className="text-xs rounded border border-amber-700/60 px-2 py-1 text-amber-300 hover:text-amber-100"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </AccordionSection>
  );
}

export default MissingPluginAccordionSection;
