/**
 * Collapsible voice groups (SDK 2.48.0) — the shell's CollapsibleGroup
 * wrapper against the REAL SDK source with a minimal group-extension adapter:
 *
 *   1. groups render expanded by default; the chevron hides the member block
 *      while the header stays usable
 *   2. the collapsed flag persists to scene-data `track:<groupId>:groupUi`
 *   3. a fresh mount hydrates the persisted flag (collapsed stays collapsed)
 *   4. toggling back re-persists {collapsed: false}
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
import {
  createMockPluginHost,
  type MockTrackHandle,
} from './helpers/mock-plugin-host';

jest.mock('@signalsandsorcery/plugin-sdk', () =>
  jest.requireActual('../../../sas-plugin-sdk/src/index'),
);
jest.mock('../../../sas-plugin-sdk/src/components/TrackRow', () => ({
  TrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/TransitionDesigner', () => ({
  TransitionDesigner: jest.requireActual('./helpers/sdk-component-stubs').StubTransitionDesigner,
}));
jest.mock('../../../sas-plugin-sdk/src/components/SorceryProgressBar', () => ({
  SorceryProgressBar: jest.requireActual('./helpers/sdk-component-stubs').StubSorceryProgressBar,
  calculateTimeBasedTarget: () => 0,
}));

import {
  GeneratorPanelShell,
  GroupCollapseChevron,
  useGeneratorPanelCore,
  type GeneratorPanelAdapter,
} from '@signalsandsorcery/plugin-sdk';
import { resetSdkStubRecorders } from './helpers/sdk-component-stubs';

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const H1: MockTrackHandle = { id: 'eng-1', dbId: 'db-1', name: 'voice-1' };
const H2: MockTrackHandle = { id: 'eng-2', dbId: 'db-2', name: 'voice-2' };

interface TestVoiceMeta {
  groupId: string;
  voiceIndex: number;
}

function makeAdapter(): GeneratorPanelAdapter {
  return {
    identity: {
      familyKey: 'collapsetest',
      familyLabel: 'CollapseTest',
      trackNamePrefix: 'collapsetest',
      logTag: 'CollapseTestPanel',
      accentColor: '#FFFFFF',
      transitionAccentColor: '#FFFFFF',
      placeholderAccentColor: '#FFFFFF',
      maxTracks: 8,
      estimatedGenerationMs: 1000,
    },
    features: {
      instrumentPicker: false,
      bulkComposePlaceholders: false,
      exportMidi: false,
      transitionDesigner: false,
      importTracks: false,
    },
    createTrackOptions: () => ({}),
    buildSystemPrompt: () => 'sys',
    parseNotesResponse: () => [],
    sound: {
      applySound: jest.fn(async () => {}),
      captureSoundDescriptor: jest.fn(async () => null),
      copySnapshot: jest.fn(async () => 'label'),
      descriptorFromSnapshot: (snap: any) => snap,
      acceptedSnapshotKind: 'preset',
      historyMax: 12,
      importSoundLabel: 'Import Preset',
      importNoun: 'preset',
      previousSoundLabel: 'Previous preset',
    },
    shuffle: {
      shuffle: jest.fn(async () => ({ appliedName: 'X' })),
      isExhaustedError: () => false,
    },
    generation: { generate: async () => {} },
    groupExtensions: [
      {
        metaKey: 'testVoice',
        asMeta: (v: unknown): TestVoiceMeta | null =>
          v &&
          typeof v === 'object' &&
          typeof (v as TestVoiceMeta).groupId === 'string' &&
          typeof (v as TestVoiceMeta).voiceIndex === 'number'
            ? (v as TestVoiceMeta)
            : null,
        groupIdOf: (m: TestVoiceMeta) => m.groupId,
        sortMembers: (a: any, b: any) => a.meta.voiceIndex - b.meta.voiceIndex,
        isComplete: (g: any) => g.members.some((m: any) => m.meta.voiceIndex === 0),
        renderGroup: (group: any, ctx: any) => (
          <div data-testid="test-group">
            <GroupCollapseChevron collapsed={ctx.collapsed} onToggle={ctx.onToggleCollapse} what="test" />
            {!ctx.collapsed && (
              <div data-testid="test-member-block">
                {group.members.map((m: any) => ctx.renderDefaultTrackRow(m.track))}
              </div>
            )}
          </div>
        ),
      },
    ],
  } as unknown as GeneratorPanelAdapter;
}

function TestPanel({ ui, adapter }: { ui: any; adapter: GeneratorPanelAdapter }): React.ReactElement {
  const core = useGeneratorPanelCore({ ui, adapter });
  return <GeneratorPanelShell core={core} />;
}

function renderPanel(sceneDataSeed: Record<string, unknown> = {}) {
  const mock = createMockPluginHost({
    handles: [H1, H2],
    sceneData: {
      'track:db-1:testVoice': { groupId: 'db-1', voiceIndex: 0 },
      'track:db-2:testVoice': { groupId: 'db-1', voiceIndex: 1 },
      ...sceneDataSeed,
    },
  });
  const ui = {
    host: mock.host,
    activeSceneId: 'scene-1',
    isAuthenticated: true,
    isConnected: true,
    sceneContext: { hasContract: true, sceneType: 'scene' },
    isExpanded: true,
  };
  const view = render(<TestPanel ui={ui as any} adapter={makeAdapter()} />);
  return { mock, view };
}

beforeEach(() => {
  resetSdkStubRecorders();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('group collapse', () => {
  it('renders expanded by default and collapses on chevron click, persisting the flag', async () => {
    const { mock, view } = renderPanel();
    await waitFor(() => expect(view.getByTestId('test-member-block')).toBeTruthy());
    expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy();
    expect(view.getByTestId('stub-trackrow-eng-2')).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByTestId('sdk-group-collapse'));
    });

    // Member rows hidden; the group header (and its chevron) stay mounted.
    expect(view.queryByTestId('test-member-block')).toBeNull();
    expect(view.getByTestId('test-group')).toBeTruthy();
    expect(view.getByTestId('sdk-group-collapse')).toBeTruthy();
    // Persisted once under the anchor's groupUi key.
    await waitFor(() => {
      expect(mock.host.setSceneData).toHaveBeenCalledWith('scene-1', 'track:db-1:groupUi', {
        collapsed: true,
      });
    });
  });

  it('hydrates a persisted collapsed flag on a fresh mount and can expand again', async () => {
    const { mock, view } = renderPanel({ 'track:db-1:groupUi': { collapsed: true } });

    // The group mounts, hydrates {collapsed: true}, and hides its members.
    await waitFor(() => expect(view.getByTestId('test-group')).toBeTruthy());
    await waitFor(() => expect(view.queryByTestId('test-member-block')).toBeNull());

    await act(async () => {
      fireEvent.click(view.getByTestId('sdk-group-collapse'));
    });

    await waitFor(() => expect(view.getByTestId('test-member-block')).toBeTruthy());
    await waitFor(() => {
      expect(mock.host.setSceneData).toHaveBeenCalledWith('scene-1', 'track:db-1:groupUi', {
        collapsed: false,
      });
    });
  });
});

it('an alternatives group says so when a track is not taken out, or not held', async () => {
  const mock = createMockPluginHost({ handles: [H1, H2].map((h, altOrder) => ({ ...h, altGroupId: 'alt-1', altOrder })) as MockTrackHandle[] });
  const refused = async (): Promise<never> => { throw new Error('The project can only be read'); };
  Object.assign(mock.host, { removeTrackAlternative: refused, setAltGroupPinned: refused });
  const ui = { host: mock.host, activeSceneId: 'scene-1', isAuthenticated: true, isConnected: true, sceneContext: { hasContract: true, sceneType: 'scene' }, isExpanded: true };
  const plain = makeAdapter();
  const view = render(<TestPanel ui={ui} adapter={{ ...plain, groupExtensions: [], features: { ...plain.features, altTracks: true } }} />);
  fireEvent.click(await view.findByTestId('sdk-alt-remove-db-1'));
  await waitFor(() => expect(mock.host.showToast).toHaveBeenCalledWith('error', 'The track was not taken out of the group', 'The project can only be read'));
  fireEvent.click(view.getByTestId('sdk-alt-group-pin-alt-1'));
  await waitFor(() => expect(mock.host.showToast).toHaveBeenCalledWith('error', 'The alternative was not held', 'The project can only be read'));
});
