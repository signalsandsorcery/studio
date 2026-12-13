/**
 * @jest-environment node
 *
 * S-522 (mgmt brief, SDK 3.26.0 host capabilities): the snapshot main keeps, its guard against `gateHostMethod`, the
 * renderer host's cache, and `executeAppTool` opts.runId as a core project's `plan:<runId>` group.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import {
  _resetHostCapabilitiesForTests,
  coreUnsupportedHostMethods,
  currentHostCapabilities,
  hostProjectKind,
  installHostCapabilityTriggers,
  onHostCapabilitiesChanged,
  previewRefusedHostMethods,
} from '../host-capabilities';
import { RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import { setCoreProjectOpening, setCurrentCoreProject } from '../core-project-state';
import type { CoreProjectState } from '../core-project-state';
import { HOST_CORE_CLASSIFICATION, coreHostUnavailableReason } from '../plugin-host-core-classification';
import { HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS } from '../../tools/plugin-host-coverage-ledger';
import { gateHostMethod } from '../project-write-gate';
import { coreWriteContextFor } from '../core-write-context';
import type { HostCapabilities } from '../../../shared/types/plugin-sdk.types';

function coreState(): CoreProjectState {
  return {
    id: 'core:/x/Song.sasproject',
    path: '/x/Song.sasproject',
    name: 'Song',
    mode: 'readWrite',
    readOnly: false,
    readOnlyWhy: null,
    seq: 0,
    committed: { generation: 0, lastSeq: 0 },
    notices: [],
    openedAt: 0,
  } as unknown as CoreProjectState;
}

let bound = false;

beforeEach(() => {
  bound = false;
  _resetHostCapabilitiesForTests(() => bound);
  setCurrentCoreProject(null);
  setCoreProjectOpening(false);
});

afterEach(() => {
  setCurrentCoreProject(null);
  setCoreProjectOpening(false);
  _resetHostCapabilitiesForTests(null);
});

describe('the snapshot', () => {
  it('none → legacy → core (with every unsupported method and its reason) → none', () => {
    // S-903 (LOW-2): the preview's recording methods are refused in every state, so listed in every kind
    // S-903 AMEND 2: so are the two sample-library writers (their legacy bodies would write the v1 library)
    const recording = previewRefusedHostMethods();
    // #608: the stock folder packs' install (startSamplePackDownload) runs in every state; the import wizard stays held
    expect(recording).toEqual(['getRecordingInputLevel', 'markRecordingChunkBoundary', 'openSampleImportWizard', 'startTrackRecording', 'stopTrackRecording']);
    const library = new Set(['openSampleImportWizard']);
    const reasons = Object.fromEntries(recording.map((m) => [m, library.has(m) ? coreHostUnavailableReason(m) : RECORDING_PREVIEW_MESSAGE]));
    expect(currentHostCapabilities()).toEqual({ projectKind: 'none', unsupported: recording, reasons, revision: 1 });
    bound = true;
    expect(currentHostCapabilities()).toEqual({ projectKind: 'legacy', unsupported: recording, reasons, revision: 2 });
    setCurrentCoreProject(coreState());
    const core = currentHostCapabilities();
    expect(core.projectKind).toBe('core');
    expect(core.revision).toBe(3);
    const want = [...HOST_CORE_CLASSIFICATION].filter(([, c]) => c.core === 'unsupported').map(([m]) => m).sort();
    expect(core.unsupported).toEqual(want);
    expect(core.unsupported.length).toBeGreaterThan(0); // J2 (S-871) routed five more; J7/J8 four (the freeze-render family)
    for (const m of core.unsupported) expect(core.reasons?.[m]).toBe(coreHostUnavailableReason(m));
    setCurrentCoreProject(null);
    bound = false;
    expect(currentHostCapabilities()).toMatchObject({ projectKind: 'none', unsupported: recording, revision: 4 });
  });

  it('mgmt ruling: while a core project opens the kind is none and only the preview recording methods are unsupported (the rest retry NO_PROJECT)', () => {
    bound = true;
    setCoreProjectOpening(true);
    expect(hostProjectKind()).toBe('none');
    expect(currentHostCapabilities().unsupported).toEqual(previewRefusedHostMethods());
  });

  it('the revision moves only when the content does', () => {
    const a = currentHostCapabilities();
    const b = currentHostCapabilities();
    expect(b.revision).toBe(a.revision);
  });

  it('the triggers push a new snapshot on every core lifecycle change; listeners get it once per change', () => {
    installHostCapabilityTriggers();
    currentHostCapabilities();
    const seen: HostCapabilities[] = [];
    const off = onHostCapabilitiesChanged((c) => seen.push(c));
    setCoreProjectOpening(true); // none → none: no change
    setCurrentCoreProject(coreState());
    setCoreProjectOpening(false);
    setCurrentCoreProject(null);
    off();
    expect(seen.map((c) => c.projectKind)).toEqual(['core', 'none']);
    expect(seen[1].revision).toBe(seen[0].revision + 1);
  });
});

describe('guard: isSupported agrees with gateHostMethod on a core project', () => {
  const all = [...new Set([...Object.keys(HOST_METHOD_TOOL_MAP), ...Object.keys(EXCLUDED_HOST_METHODS)])];

  it('covers the whole host surface', () => {
    expect(all.length).toBeGreaterThan(100);
    for (const m of all) expect(HOST_CORE_CLASSIFICATION.has(m)).toBe(true);
  });

  it.each([['core'], ['legacy']])('%s: a method is listed unsupported exactly when the gate refuses it NOT_IMPLEMENTED', async (kind) => {
    bound = true;
    if (kind === 'core') setCurrentCoreProject(coreState());
    const caps = currentHostCapabilities();
    for (const m of all) {
      let refused = false;
      try {
        await gateHostMethod('sas-test', m);
      } catch (err: unknown) {
        refused = (err as { code?: unknown }).code === 'NOT_IMPLEMENTED';
      }
      expect([m, caps.unsupported.includes(m)]).toEqual([m, refused]);
    }
  });
});

describe('executeAppTool opts.runId on a core project (plan:<runId>)', () => {
  it('a panel\'s agent turn (plugin door, verified) groups under plan:<runId>', () => {
    setCurrentCoreProject(coreState());
    const ctx = coreWriteContextFor({ participantId: 'plugin:sas-chat', kind: 'agent', surface: 'plugin', verified: true, runId: 'turn-42' }, 'intent-1');
    expect(ctx.group).toBe('plan:turn-42');
    expect(ctx.runId).toBe('turn-42');
  });

  it('a human, a CLI, an unverified door or a system call with a runId still gets its own call group', () => {
    setCurrentCoreProject(coreState());
    for (const actor of [
      { participantId: 'plugin:sas-chat', kind: 'human' as const, surface: 'plugin' as const, verified: true, runId: 'turn-42' },
      { participantId: 'anonymous:cli', kind: 'agent' as const, surface: 'cli' as const, verified: false, runId: 'turn-42' },
      { participantId: 'plugin:sas-chat', kind: 'agent' as const, surface: 'plugin' as const, verified: false, runId: 'turn-42' },
    ]) {
      expect(coreWriteContextFor(actor, 'intent-9').group).toBe('plan:call-intent-9');
    }
  });
});

describe('the core unsupported list helper', () => {
  it('is sorted and only names unsupported methods', () => {
    const { unsupported } = coreUnsupportedHostMethods();
    expect([...unsupported].sort()).toEqual(unsupported);
    for (const m of unsupported) expect(HOST_CORE_CLASSIFICATION.get(m)?.core).toBe('unsupported');
  });
});
