/**
 * PluginAccordionSection
 *
 * Renders a generator plugin's UI inside an AccordionSection.
 * Supports both built-in plugins (direct getUIComponent()) and
 * external plugins (loaded via sas-plugin:// protocol UMD bundles).
 * Wraps the plugin component in an ErrorBoundary so a crashing
 * plugin shows a fallback, not a white screen.
 */

import React, { Component, useState, useEffect, useCallback, type ErrorInfo, type ReactNode, type ComponentType } from 'react';
import { AccordionSection } from './AccordionSection';
import { recordingOffSubtitle, RecordingPreviewNotice } from './RecordingPreviewNotice';
import { BrowserSamplePackStatusBadge } from './BrowserSamplePackStatusBadge';
import { BrowserWebSynthPresetPicker } from './BrowserWebSynthPresetPicker';
import type {
  GeneratorPlugin,
  PluginHost,
  PluginUIProps,
  PluginSceneContext,
} from '../../shared/types/plugin-sdk.types';
import { RendererPluginHost } from '../services/renderer-plugin-host';
import { loadPluginComponent } from '../services/plugin-component-loader';
import { DEFAULT_TIME_SIGNATURE, manifestSupportsMeter } from '../../shared/utils/time-signature';
import { plainError } from '../../shared/plain-error';

// ============================================================================
// Error Boundary
// ============================================================================

interface ErrorBoundaryProps {
  pluginId: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class PluginErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error(
      `[PluginErrorBoundary] Plugin "${this.props.pluginId}" crashed:`,
      error,
      errorInfo.componentStack
    );
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="p-3 text-sm text-sas-danger bg-sas-danger/10 rounded-md border border-sas-danger/40" data-testid="error-boundary">
          <p className="font-medium">Plugin Error</p>
          <p className="mt-1 text-sas-danger text-xs">
            {this.state.error?.message ?? 'An unexpected error occurred'}
          </p>
          <button
            className="mt-2 text-xs text-sas-danger hover:text-sas-text underline"
            onClick={(): void => this.setState({ hasError: false, error: null })}
          >
            Try Again
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

// ============================================================================
// External Plugin Component Wrapper
// ============================================================================

interface ExternalPluginWrapperProps {
  pluginId: string;
  rendererUrl: string;
  pluginUIProps: PluginUIProps;
}

/**
 * Dynamically loads an external plugin's renderer component via sas-plugin:// protocol.
 */
function ExternalPluginWrapper({ pluginId, rendererUrl, pluginUIProps }: ExternalPluginWrapperProps): React.ReactElement {
  const [ExternalComponent, setExternalComponent] = useState<ComponentType<PluginUIProps> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      try {
        const component = await loadPluginComponent(pluginId, rendererUrl);
        if (cancelled) return;

        if (component) {
          setExternalComponent(() => component);
        } else {
          setLoadError('Failed to load plugin UI component');
        }
      } catch (err: unknown) {
        if (cancelled) return;
        setLoadError(plainError(err));
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    load();
    return () => { cancelled = true; };
  }, [pluginId, rendererUrl]);

  if (isLoading) {
    return (
      <div className="p-3 text-sas-muted text-xs text-center">
        Loading plugin...
      </div>
    );
  }

  if (loadError || !ExternalComponent) {
    return (
      <div className="p-3 text-sm text-sas-danger bg-sas-danger/10 rounded-md border border-sas-danger/40">
        <p className="font-medium">Plugin Load Error</p>
        <p className="mt-1 text-sas-danger text-xs">
          {loadError ?? 'Component not available'}
        </p>
      </div>
    );
  }

  return <ExternalComponent {...pluginUIProps} />;
}

// ============================================================================
// PluginAccordionSection
// ============================================================================

interface PluginAccordionSectionProps {
  /** The loaded plugin instance */
  plugin: GeneratorPlugin;
  /** The scoped PluginHost for this plugin */
  host: PluginHost;
  /** Whether the section is expanded */
  isExpanded: boolean;
  /** Toggle callback */
  onToggle: (sectionId: string) => void;
  /** Opens the section for a panel that asks to be seen. Never closes it. */
  onExpand: (sectionId: string) => void;
  /** Active scene ID */
  activeSceneId: string | null;
  /** Whether user is authenticated */
  isAuthenticated: boolean;
  /** Whether all systems are connected */
  isConnected: boolean;
  /** Deck ID */
  deckId?: 'left' | 'right';
  /** Show loading spinner in the accordion header */
  isLoading?: boolean;
  /** Additional content rendered in the accordion header (e.g. Add button) */
  headerContent?: React.ReactNode;
  /** Override the testId for the accordion section */
  testId?: string;
  /** URL to load external plugin renderer bundle (null = use built-in getUIComponent) */
  rendererUrl?: string | null;
  /** Scene-level context: contract state, chords, BPM, etc. */
  sceneContext?: PluginSceneContext | null;
  /** Callback to open the scene selector */
  onSelectScene?: (() => void) | null;
  /** Callback to open the contract/chords section */
  onOpenContract?: (() => void) | null;
  /** Optional CSS custom properties for arcane background imagery */
  backgroundStyle?: React.CSSProperties;
  /** Optional hint text shown after the title when the section is collapsed */
  subtitle?: string;
  /**
   * The plugin manifest's meter declaration (SDK 2.50.0). Absent ⇒ 4/4-only.
   * When the active scene's `sceneContext.timeSignature` falls outside it,
   * the section renders header-only with a "not available in <meter>"
   * subtitle and the panel body does not mount (expansion blocked).
   */
  supportedTimeSignatures?: string[] | '*';
  /**
   * S-871 P12 (D-714): the panel records, which the preview does not do. The section still opens, but shows the
   * host's RecordingPreviewNotice instead of the panel: the panel's body never mounts (nothing plays, no input opens).
   */
  recordingRefused?: boolean;
  /** S-866 A3: host content under the panel's body (the Recorder's recorded takes, under the store-recording lab switch). */
  footer?: ReactNode;
}

export function PluginAccordionSection({
  plugin,
  host,
  isExpanded,
  onToggle,
  onExpand,
  activeSceneId,
  isAuthenticated,
  isConnected,
  deckId,
  isLoading,
  headerContent,
  testId,
  rendererUrl,
  sceneContext,
  onSelectScene,
  onOpenContract,
  backgroundStyle,
  subtitle,
  supportedTimeSignatures,
  recordingRefused,
  footer,
}: PluginAccordionSectionProps): React.ReactElement {
  // --- Meter gate (SDK 2.50.0) ------------------------------------------
  // A plugin whose manifest doesn't cover the active scene's time signature
  // renders header-only: subtitle explains why, the body never mounts, and
  // expansion is blocked (an open section collapses). Only judged when a
  // scene context exists; an absent timeSignature (older host build) means
  // '4/4', so undeclared manifests — every plugin today — stay unblocked.
  const sceneMeter = sceneContext?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
  const meterBlocked = !!sceneContext && !manifestSupportsMeter(supportedTimeSignatures, sceneMeter);
  const supportsText =
    supportedTimeSignatures === undefined
      ? DEFAULT_TIME_SIGNATURE
      : supportedTimeSignatures === '*'
        ? 'all meters'
        : supportedTimeSignatures.join(', ');
  const meterSubtitle = `not available in ${sceneMeter} — supports ${supportsText}`;
  // --- Sync activeSceneId to RendererPluginHost -------------------------
  // Set synchronously during render (not in useEffect) so that child
  // component effects (which fire before parent effects) already see the
  // correct scene ID when they call host.invoke(). A useEffect here would
  // run AFTER children's effects, causing a race where adoptSceneTracks()
  // fires with a stale/null scene ID.
  if (host && host instanceof RendererPluginHost) {
    host._setActiveSceneId(activeSceneId);
  }

  // --- Plugin-driven header content & loading state ---------------------
  const [pluginHeaderContent, setPluginHeaderContent] = useState<ReactNode | null>(null);
  const [pluginIsLoading, setPluginIsLoading] = useState(false);

  const handleHeaderContent = useCallback((content: ReactNode | null): void => {
    setPluginHeaderContent(content);
  }, []);

  const handleLoading = useCallback((loading: boolean): void => {
    setPluginIsLoading(loading);
  }, []);

  // Build the props the plugin component receives
  // A panel calls this after a wait (Add Track, an import), often from an older render, when the musician may have opened
  // the section already. So it says "open", never "toggle".
  const handleExpandSelf = useCallback((): void => {
    onExpand(plugin.id);
  }, [onExpand, plugin.id]);

  const pluginUIProps: PluginUIProps = {
    host,
    activeSceneId,
    isAuthenticated,
    isConnected,
    deckId,
    onHeaderContent: handleHeaderContent,
    onLoading: handleLoading,
    sceneContext,
    onSelectScene,
    onOpenContract,
    onExpandSelf: handleExpandSelf,
    isExpanded,
  };

  // Decide whether to use built-in component or load external
  const isExternal = !!rendererUrl;

  if (recordingRefused === true) {
    return (
      <AccordionSection
        id={plugin.id}
        title={plugin.displayName}
        isExpanded={isExpanded}
        onToggle={onToggle}
        isLoading={false}
        testId={testId}
        backgroundStyle={backgroundStyle}
        subtitle={recordingOffSubtitle()}
      >
        <RecordingPreviewNotice host={host} />
      </AccordionSection>
    );
  }

  if (meterBlocked) {
    // Header-only render: forces collapsed (an already-open section closes),
    // swallows toggles, and never mounts the panel body — the plugin's UI
    // must not run against a scene meter it can't author for.
    return (
      <AccordionSection
        id={plugin.id}
        title={plugin.displayName}
        isExpanded={false}
        onToggle={(): void => {}}
        isLoading={false}
        testId={testId}
        backgroundStyle={backgroundStyle}
        subtitle={meterSubtitle}
      >
        {null}
      </AccordionSection>
    );
  }

  return (
    <AccordionSection
      id={plugin.id}
      title={plugin.displayName}
      isExpanded={isExpanded}
      onToggle={onToggle}
      isLoading={isLoading || pluginIsLoading}
      headerContent={headerContent ?? pluginHeaderContent}
      testId={testId}
      backgroundStyle={backgroundStyle}
      subtitle={subtitle}
    >
      <PluginErrorBoundary pluginId={plugin.id}>
        {isExternal ? (
          <ExternalPluginWrapper
            pluginId={plugin.id}
            rendererUrl={rendererUrl}
            pluginUIProps={pluginUIProps}
          />
        ) : (
          (() => {
            const PluginComponent = plugin.getUIComponent();
            return <PluginComponent {...pluginUIProps} />;
          })()
        )}
      </PluginErrorBoundary>
      {isExpanded &&
        (plugin.id === '@signalsandsorcery/drum-generator' ||
          plugin.id === '@signalsandsorcery/instrument-generator') && (
          <BrowserSamplePackStatusBadge
            packId={
              plugin.id === '@signalsandsorcery/drum-generator'
                ? 'sas-drum-pack'
                : 'sas-instrument-pack'
            }
            className="mx-2 mb-2"
          />
        )}
      <BrowserWebSynthPresetPicker
        pluginId={plugin.id}
        activeSceneId={activeSceneId}
        isExpanded={isExpanded}
        modalOnly={true}
      />
      {footer}
    </AccordionSection>
  );
}

export default PluginAccordionSection;
