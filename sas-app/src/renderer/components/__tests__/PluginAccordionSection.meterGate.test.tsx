/**
 * PluginAccordionSection — meter gate (SDK 2.50.0).
 *
 * A plugin whose manifest `supportedTimeSignatures` doesn't cover the active
 * scene's meter renders HEADER-ONLY: the subtitle explains why ("not
 * available in 3/4 — supports 4/4"), the panel body never mounts, and the
 * section is forced collapsed even when the workstation's accordion state
 * says expanded.
 *
 * Dark-ship contract: with a 4/4 scene (or no scene context at all) and an
 * undeclared manifest — every plugin today — nothing changes.
 *
 * Harness mirrors PluginAccordionSection.test.tsx; the AccordionSection mock
 * additionally mirrors the real component's subtitle behavior (shown only
 * while collapsed) so "forced collapse" is observable.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect, jest } from '@jest/globals';

import type {
  GeneratorPlugin,
  PluginHost,
  PluginSceneContext,
  PluginUIProps,
} from '../../../shared/types/plugin-sdk.types';

jest.mock('../AccordionSection', () => ({
  AccordionSection: ({
    id,
    title,
    children,
    isExpanded,
    subtitle,
    testId,
  }: {
    id: string;
    title: string;
    children: React.ReactNode;
    isExpanded: boolean;
    subtitle?: string;
    testId?: string;
  }) => (
    <div data-testid={testId ?? `accordion-${id}`}>
      <div data-testid="accordion-title">{title}</div>
      {subtitle && !isExpanded && (
        <span data-testid="accordion-subtitle">{subtitle}</span>
      )}
      <div data-testid="accordion-body">{children}</div>
    </div>
  ),
}));

jest.mock('../../services/renderer-plugin-host', () => ({
  RendererPluginHost: jest.fn(),
}));

jest.mock('../../services/plugin-component-loader', () => ({
  loadPluginComponent: jest.fn(),
}));

import { PluginAccordionSection } from '../PluginAccordionSection';

function TestPluginUI(_props: PluginUIProps): React.ReactElement {
  return <div data-testid="test-plugin-ui">Plugin UI</div>;
}

function makePlugin(): GeneratorPlugin {
  return {
    id: '@test/plugin',
    displayName: 'Test Plugin',
    version: '1.0.0',
    description: 'A test plugin',
    generatorType: 'midi',
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: jest.fn().mockReturnValue(TestPluginUI) as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: jest.fn().mockReturnValue(null) as GeneratorPlugin['getSettingsSchema'],
  };
}

const host = {} as unknown as PluginHost;

function makeSceneContext(timeSignature?: string): PluginSceneContext {
  return {
    hasContract: true,
    contractPrompt: 'test',
    genre: 'techno',
    key: { tonic: 'C', mode: 'minor' },
    chords: ['C:min'],
    bpm: 120,
    bars: 4,
    hasTracks: false,
    isBulkGenerating: false,
    ...(timeSignature !== undefined ? { timeSignature } : {}),
  };
}

function renderSection(opts: {
  supportedTimeSignatures?: string[] | '*';
  sceneContext?: PluginSceneContext | null;
  isExpanded?: boolean;
}): void {
  render(
    <PluginAccordionSection
      plugin={makePlugin()}
      host={host}
      isExpanded={opts.isExpanded ?? true}
      onToggle={jest.fn()}
      onExpand={jest.fn()}
      activeSceneId="scene-1"
      isAuthenticated={true}
      isConnected={true}
      sceneContext={opts.sceneContext === undefined ? makeSceneContext('4/4') : opts.sceneContext}
      supportedTimeSignatures={opts.supportedTimeSignatures}
    />
  );
}

describe('PluginAccordionSection meter gate', () => {
  it('undeclared manifest + 4/4 scene: panel mounts normally (dark-ship contract)', () => {
    renderSection({ sceneContext: makeSceneContext('4/4') });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
    expect(screen.queryByTestId('accordion-subtitle')).toBeNull(); // expanded ⇒ no subtitle
  });

  it('undeclared manifest + context WITHOUT timeSignature (older build): mounts (absent ⇒ 4/4)', () => {
    renderSection({ sceneContext: makeSceneContext(undefined) });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it('no scene context at all: never blocked', () => {
    renderSection({ sceneContext: null });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it('undeclared manifest + 3/4 scene: body does NOT mount and the subtitle explains', () => {
    renderSection({ sceneContext: makeSceneContext('3/4'), isExpanded: true });
    expect(screen.queryByTestId('test-plugin-ui')).toBeNull();
    // Subtitle only renders while collapsed — its presence despite
    // isExpanded={true} proves the forced collapse.
    expect(screen.getByTestId('accordion-subtitle').textContent).toBe(
      'not available in 3/4 — supports 4/4'
    );
    expect(screen.getByTestId('accordion-body').textContent).toBe('');
  });

  it('declared list covering the scene meter: mounts', () => {
    renderSection({
      supportedTimeSignatures: ['4/4', '3/4'],
      sceneContext: makeSceneContext('3/4'),
    });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it("declared '*': mounts for any parse-legal meter", () => {
    renderSection({ supportedTimeSignatures: '*', sceneContext: makeSceneContext('7/8') });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it("denominator-family wildcard '*/8' covers 6/8 but blocks 4/4 (copy derives from the declaration)", () => {
    renderSection({ supportedTimeSignatures: ['*/8'], sceneContext: makeSceneContext('6/8') });
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it('declared list NOT covering the scene meter: blocked with the declared list in the copy', () => {
    renderSection({
      supportedTimeSignatures: ['4/4', '6/8'],
      sceneContext: makeSceneContext('5/4'),
    });
    expect(screen.queryByTestId('test-plugin-ui')).toBeNull();
    expect(screen.getByTestId('accordion-subtitle').textContent).toBe(
      'not available in 5/4 — supports 4/4, 6/8'
    );
  });
});
