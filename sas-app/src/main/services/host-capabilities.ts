/**
 * S-522 (mgmt brief; SDK 3.26.0 host capabilities, s490 patch b5669f5a): what the plugin host can do on the bound
 * project, as one snapshot the panels read synchronously (`PluginHost.isSupported`, `getHostCapabilities`,
 * `onHostCapabilitiesChanged`).
 *
 *   - `projectKind`: `'core'` while a core project is open; `'none'` while nothing is bound or a core project is being
 *     opened; else `'legacy'`.
 *   - `unsupported`: on `'core'`, every host method `HOST_CORE_CLASSIFICATION` classes `unsupported` (exactly the
 *     methods `gateHostMethod` refuses with `NOT_IMPLEMENTED`), with `coreHostUnavailableReason` as each reason.
 *     `'legacy'`: none. `'none'` (mgmt ruling): none either: a panel's call then gets `NO_PROJECT` and retries, so
 *     nothing is hidden for the seconds of an open.
 *     S-903 (S-871 P12 review LOW-2, D-714): except the preview's recording methods, which `gateHostMethod` refuses
 *     in every state: they are listed in every kind (reason: recordingRefusalMessage() off a core project).
 *   - `revision` increases by one whenever the snapshot's content changes.
 *
 * The main process recomputes it on every change of the bound project (`refreshHostCapabilities`, wired by
 * `installHostCapabilityTriggers`), and pushes it to subscribers (`pluginHost:subscribe` 'hostCapabilitiesChanged');
 * a panel's first read pulls it through `pluginHost:invoke` `getHostCapabilities`.
 */

import type { HostCapabilities, HostProjectKind } from '../../shared/types/plugin-sdk.types';
import { getCurrentCoreProject, isCoreProjectOpening, onCoreProjectStateChanged } from './core-project-state';
import { HOST_CORE_CLASSIFICATION, classifyHostMethodForCore, coreHostUnavailableReason } from './plugin-host-core-classification';
import { PREVIEW_SAMPLE_LIBRARY_HOST_METHODS } from '../../shared/preview/preview-limitations';
import { recordingRefusalMessage } from './store-recording-lab';

export type HostCapabilityListener = (capabilities: HostCapabilities) => void;

/** The legacy binding, read lazily (the binding service pulls in the music DB). Test seam below. */
const bindingReader = (): boolean => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { projectBindingService } = require('../../music-engine/services/project-binding-service') as typeof import('../../music-engine/services/project-binding-service');
  return projectBindingService.getCurrentProject() !== null;
};
let legacyBound: () => boolean = bindingReader;

let current: HostCapabilities | null = null;
const listeners = new Set<HostCapabilityListener>();

/** The project kind the host serves now. */
export function hostProjectKind(): HostProjectKind {
  if (getCurrentCoreProject() !== null) return 'core';
  if (isCoreProjectOpening()) return 'none';
  try {
    return legacyBound() ? 'legacy' : 'none';
  } catch {
    return 'none';
  }
}

/** The host methods a core project refuses, sorted, with their reasons. */
export function coreUnsupportedHostMethods(): { unsupported: string[]; reasons: Record<string, string> } {
  const unsupported: string[] = [];
  const reasons: Record<string, string> = {};
  for (const [method] of HOST_CORE_CLASSIFICATION) {
    // S-866: classified live (the store-recording lab switch routes the recorder's methods).
    if (classifyHostMethodForCore(method).core !== 'unsupported') continue;
    unsupported.push(method);
    const why = coreHostUnavailableReason(method);
    if (why !== null) reasons[method] = why;
  }
  unsupported.sort();
  return { unsupported, reasons };
}

/**
 * S-903: the host methods refused in the preview whatever is open (the recording family; S-903 AMEND 2: and the
 * sample-library writers, whose legacy bodies would write the v1 library), sorted.
 */
export function previewRefusedHostMethods(): string[] {
  return [...HOST_CORE_CLASSIFICATION]
    .map(([method]) => [method, classifyHostMethodForCore(method)] as const)
    .filter(([method, cls]) => cls.core === 'unsupported' && (cls.family === 'recording' || PREVIEW_SAMPLE_LIBRARY_HOST_METHODS.has(method)))
    .map(([method]) => method)
    .sort();
}

function contentOf(kind: HostProjectKind): Omit<HostCapabilities, 'revision'> {
  if (kind !== 'core') {
    const unsupported = previewRefusedHostMethods();
    const reasons = Object.fromEntries(
      unsupported.map((m) => [m, PREVIEW_SAMPLE_LIBRARY_HOST_METHODS.has(m) ? coreHostUnavailableReason(m) ?? 'not available in this preview yet' : recordingRefusalMessage(m)])
    );
    return { projectKind: kind, unsupported, reasons };
  }
  const { unsupported, reasons } = coreUnsupportedHostMethods();
  return { projectKind: kind, unsupported, reasons };
}

function sameContent(a: Omit<HostCapabilities, 'revision'>, b: Omit<HostCapabilities, 'revision'>): boolean {
  return a.projectKind === b.projectKind && a.unsupported.length === b.unsupported.length && a.unsupported.every((m, i) => m === b.unsupported[i]);
}

/** Recompute; on a change bump the revision and tell every listener. Returns the snapshot. */
export function refreshHostCapabilities(): HostCapabilities {
  const next = contentOf(hostProjectKind());
  if (current !== null && sameContent(current, next)) return current;
  current = { ...next, revision: (current?.revision ?? 0) + 1 };
  const snap = current;
  for (const l of [...listeners]) {
    try {
      l(snap);
    } catch (err: unknown) {
      console.warn('[host-capabilities] a listener threw:', err instanceof Error ? err.message : err);
    }
  }
  return snap;
}

/** The current snapshot (computed now: a pull is always current). */
export function currentHostCapabilities(): HostCapabilities {
  return refreshHostCapabilities();
}

export function onHostCapabilitiesChanged(listener: HostCapabilityListener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

let installed: (() => void) | null = null;

/**
 * Recompute on every change of the bound project: the core lifecycle's state setters (open, adopted, closed, the
 * opening window) and the legacy binding's `bound` / `unbound`. Idempotent; returns the uninstall.
 */
export function installHostCapabilityTriggers(): () => void {
  if (installed) return installed;
  const offs: Array<() => void> = [onCoreProjectStateChanged(() => void refreshHostCapabilities())];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { projectBindingService } = require('../../music-engine/services/project-binding-service') as typeof import('../../music-engine/services/project-binding-service');
    const onBinding = (): void => void refreshHostCapabilities();
    projectBindingService.on('bound', onBinding);
    projectBindingService.on('unbound', onBinding);
    offs.push(() => {
      projectBindingService.off('bound', onBinding);
      projectBindingService.off('unbound', onBinding);
    });
  } catch (err: unknown) {
    console.warn('[host-capabilities] the legacy binding is not observed:', err instanceof Error ? err.message : err);
  }
  installed = (): void => {
    for (const off of offs) off();
    installed = null;
  };
  return installed;
}

/** Test seam: the legacy binding reader (null: the binding service), and a fresh snapshot (revision restarts). */
export function _resetHostCapabilitiesForTests(bound: (() => boolean) | null = null): void {
  legacyBound = bound ?? bindingReader;
  current = null;
  listeners.clear();
  installed?.();
}
