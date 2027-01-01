/**
 * Unit tests for PluginAccordionSection component
 *
 * Tests:
 * - Renders plugin displayName in accordion title
 * - Renders built-in plugin UI component
 * - Error boundary catches thrown errors and shows error message
 * - Error boundary "Try Again" resets state
 * - Syncs activeSceneId to host on prop change
 * - headerContent callback updates accordion header
 * - onLoading callback controls spinner
 */

import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

import type {
  GeneratorPlugin,
  PluginHost,
  PluginUIProps,
} from '../../../shared/types/plugin-sdk.types';

// Mock AccordionSection to be a simple wrapper
jest.mock('../AccordionSection', () => ({
  AccordionSection: ({
    id,
    title,
    children,
    isLoading,
    headerContent,
    testId,
  }: {
    id: string;
    title: string;
    children: React.ReactNode;
    isLoading?: boolean;
    headerContent?: React.ReactNode;
    testId?: string;
  }) => (
    <div data-testid={testId ?? `accordion-${id}`}>
      <div data-testid="accordion-title">{title}</div>
      {isLoading && <span data-testid="accordion-loading">Loading...</span>}
      {headerContent && (
        <div data-testid="accordion-header-content">{headerContent}</div>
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
import { useAccordionState } from '../../hooks/useAccordionState';
import { RendererPluginHost } from '../../services/renderer-plugin-host';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function TestPluginUI(props: PluginUIProps): React.ReactElement {
  return (
    <div data-testid="test-plugin-ui">
      Plugin UI for {props.activeSceneId}
    </div>
  );
}

function CrashingPluginUI(): React.ReactElement {
  throw new Error('Plugin crashed!');
}

function makePlugin(overrides?: Partial<GeneratorPlugin>): GeneratorPlugin {
  return {
    id: '@test/plugin',
    displayName: 'Test Plugin',
    version: '1.0.0',
    description: 'A test plugin',
    generatorType: 'midi',
    activate: jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined),
    deactivate: jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined),
    getUIComponent: jest
      .fn()
      .mockReturnValue(TestPluginUI) as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: jest
      .fn()
      .mockReturnValue(null) as GeneratorPlugin['getSettingsSchema'],
    ...overrides,
  };
}

function makeHost(): PluginHost {
  return {
    _setActiveSceneId: jest.fn(),
    settings: {
      get: jest.fn(),
      set: jest.fn(),
      getAll: jest.fn().mockReturnValue({}),
      onChange: jest.fn(),
    },
  } as unknown as PluginHost;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PluginAccordionSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders plugin displayName in accordion title', () => {
    const plugin = makePlugin({ displayName: 'My Synth' });
    render(
      <PluginAccordionSection
        plugin={plugin}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(screen.getByTestId('accordion-title').textContent).toBe('My Synth');
  });

  it('opens for a panel that asks late, and never folds a section the musician opened meanwhile', () => {
    const asks: Array<() => void> = [];
    const plugin = makePlugin({
      getUIComponent: (() => function Asks(props: PluginUIProps): React.ReactElement {
        asks.push(() => props.onExpandSelf?.());
        return <div />;
      }) as unknown as GeneratorPlugin['getUIComponent'],
    });
    let accordion!: ReturnType<typeof useAccordionState>;
    const host = makeHost();
    const Page = (): React.ReactElement => {
      accordion = useAccordionState({ persistToStorage: false, mutuallyExclusiveGroups: [['scenes', plugin.id, 'other']] });
      return (
        <PluginAccordionSection
          plugin={plugin}
          host={host}
          isExpanded={accordion.isExpanded(plugin.id)}
          onToggle={accordion.toggleSection}
          onExpand={accordion.openSection}
          activeSceneId="scene-1"
          isAuthenticated={true}
          isConnected={true}
        />
      );
    };
    render(<Page />);
    const whileClosed = asks[0];
    act(() => accordion.toggleSection(plugin.id));
    act(() => { whileClosed(); whileClosed(); });
    expect(accordion.expandedSections).toMatchObject({ [plugin.id]: true, scenes: false, other: false });

    act(() => accordion.toggleSection('scenes'));
    act(() => whileClosed());
    expect(accordion.expandedSections).toMatchObject({ [plugin.id]: true, scenes: false, other: false });
  });

  it('renders built-in plugin UI component', () => {
    render(
      <PluginAccordionSection
        plugin={makePlugin()}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(screen.getByTestId('test-plugin-ui')).toBeTruthy();
  });

  it('error boundary catches thrown errors and shows error message', () => {
    // Suppress console.error from error boundary
    const consoleSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const crashPlugin = makePlugin({
      getUIComponent: jest
        .fn()
        .mockReturnValue(
          CrashingPluginUI,
        ) as GeneratorPlugin['getUIComponent'],
    });
    render(
      <PluginAccordionSection
        plugin={crashPlugin}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(screen.getByText('Plugin Error')).toBeTruthy();
    expect(screen.getByText('Plugin crashed!')).toBeTruthy();
    // assertNoErrorBoundary() of the web tests looks for this.
    expect(screen.getByTestId('error-boundary')).toBeTruthy();
    consoleSpy.mockRestore();
  });

  it('error boundary "Try Again" resets state', () => {
    const consoleSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    let shouldCrash = true;
    function MaybeCrashUI(): React.ReactElement {
      if (shouldCrash) throw new Error('crash');
      return <div data-testid="recovered">OK</div>;
    }
    const plugin = makePlugin({
      getUIComponent: jest
        .fn()
        .mockReturnValue(MaybeCrashUI) as GeneratorPlugin['getUIComponent'],
    });
    render(
      <PluginAccordionSection
        plugin={plugin}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(screen.getByText('Plugin Error')).toBeTruthy();
    shouldCrash = false;
    fireEvent.click(screen.getByText('Try Again'));
    expect(screen.getByTestId('recovered')).toBeTruthy();
    consoleSpy.mockRestore();
  });

  it('syncs activeSceneId to host on prop change', () => {
    // Need to make host look like a RendererPluginHost instance
    const host = makeHost();
    Object.setPrototypeOf(host, RendererPluginHost.prototype);
    const { rerender } = render(
      <PluginAccordionSection
        plugin={makePlugin()}
        host={host}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(
      (host as unknown as { _setActiveSceneId: jest.Mock })._setActiveSceneId,
    ).toHaveBeenCalledWith('scene-1');
    rerender(
      <PluginAccordionSection
        plugin={makePlugin()}
        host={host}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-2"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(
      (host as unknown as { _setActiveSceneId: jest.Mock })._setActiveSceneId,
    ).toHaveBeenCalledWith('scene-2');
  });

  it('headerContent callback updates accordion header', () => {
    function HeaderPlugin(props: PluginUIProps): React.ReactElement {
      React.useEffect(() => {
        if (props.onHeaderContent) {
          props.onHeaderContent(<span>Custom Header</span>);
        }
      }, [props.onHeaderContent]);
      return <div>Plugin Body</div>;
    }
    const plugin = makePlugin({
      getUIComponent: jest
        .fn()
        .mockReturnValue(HeaderPlugin) as GeneratorPlugin['getUIComponent'],
    });
    render(
      <PluginAccordionSection
        plugin={plugin}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(
      screen.getByTestId('accordion-header-content').textContent,
    ).toBe('Custom Header');
  });

  it('onLoading callback controls spinner', () => {
    function LoadingPlugin(props: PluginUIProps): React.ReactElement {
      React.useEffect(() => {
        if (props.onLoading) {
          props.onLoading(true);
        }
      }, [props.onLoading]);
      return <div>Plugin</div>;
    }
    const plugin = makePlugin({
      getUIComponent: jest
        .fn()
        .mockReturnValue(LoadingPlugin) as GeneratorPlugin['getUIComponent'],
    });
    render(
      <PluginAccordionSection
        plugin={plugin}
        host={makeHost()}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />,
    );
    expect(screen.getByTestId('accordion-loading')).toBeTruthy();
  });
});
