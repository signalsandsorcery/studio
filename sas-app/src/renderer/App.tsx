import React, { useEffect, useState } from 'react';
import { updateNoticeToast } from './services/update-notice';
import type { ToastOptions } from './types/toast';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useAppDispatch } from './store/hooks';
import { checkAuth } from './store/slices/authSlice';
import WorkstationPage from './pages/WorkstationPage';
import SetupWizardPage from './pages/SetupWizardPage';
import TitleBar from './components/TitleBar';
import { ToolValidator } from './components/ToolValidator';
import { ConnectionProvider } from './contexts/ConnectionContext';
import { ToastProvider } from './contexts/ToastContext';
import { ToastContainer } from './components/ToastContainer';
import { RenderLockToastListener } from './components/RenderLockToastListener';
import { PluginBusyToastListener } from './components/PluginBusyToastListener';
import { DroppedFilesNotice } from './components/DroppedFilesNotice';
import { CorePluginScanToastListener } from './components/CorePluginScanToastListener';
import { BrowserToastHost } from './components/BrowserToastHost';
import { OtherTabNotice, UnsavedRecordingNotice } from './components/OtherTabNotice';
import { LoadNotice } from './components/LoadNotice';
import { StorageRoomNotice } from './components/StorageRoomNotice';
import { UnreadableProjectNotice } from './components/UnreadableProjectNotice';
import { WebFxEditor } from './components/WebFxEditor';
import { BindingProvider } from './contexts/BindingContext';
import { AuthExpiryGuard } from './components/AuthExpiryGuard';
import { AudioRoutingProvider } from './contexts/AudioRoutingContext';
import { EngineProvider, useEngine } from './contexts/EngineContext';
import { ProjectLoadingOverlay } from './components/ProjectLoadingOverlay';
import { ArcaneSpinner } from './components/ArcaneSpinner';
// Initialize test query handler for HTTP endpoint testing
import { CommandLayer } from './commands/AgentCursorOverlay';

/** Wrapper that reads projectLoading from EngineContext (must be a child of EngineProvider) */
function ProjectLoadingOverlayWrapper(): React.ReactElement | null {
  const { projectLoading, projectSaving, projectCopyingHere, projectSavingProgress } = useEngine();
  return <ProjectLoadingOverlay visible={projectLoading} saving={projectSaving} here={projectCopyingHere} progress={projectSavingProgress} />;
}

function App() {
  const dispatch = useAppDispatch();
  const [, setShowDebugPanel] = useState(false);
  const [setupComplete, setSetupComplete] = useState<boolean | null>(null);

  // E2E test mode: bypass setup wizard for Playwright tests
  // Check both direct window property (injected via page.evaluate) and contextBridge exposed value
  const isE2ETestMode = typeof window !== 'undefined' &&
    ((window as any).__E2E_TEST_MODE__ === true || window.__E2E_TEST_MODE__ === true);

  // Check setup completion status on mount
  // Always verify critical dependencies are installed, not just the stored flag
  useEffect(() => {
    const checkSetupStatus = async (): Promise<void> => {
      // In E2E test mode, skip the setup wizard
      if (isE2ETestMode) {
        console.log('[App] E2E test mode - skipping setup wizard');
        setSetupComplete(true);
        return;
      }

      try {
        // Check actual dependency status
        // Built-in Simulacrum satisfies the default synth requirement without requiring external Surge XT.vst3
        const surge = await window.electronAPI.setup.checkSurgeXt().catch(() => ({ installed: false, loadable: false }));
        const synthReady =
          ('builtInDefault' in surge && surge.builtInDefault === true) ||
          (surge.installed && (!window.electronAPI.setup.linuxSurgeSetup || surge.loadable === true));

        if (!synthReady) {
          console.log('[App] Default synth engine not ready, showing setup wizard');
          setSetupComplete(false);
          return;
        }

        // All critical dependencies present, check stored completion flag
        const isComplete = await window.electronAPI.store.get('setupComplete');
        setSetupComplete(!!isComplete);
      } catch (error) {
        console.error('[App] Failed to check setup status:', error);
        // Default to showing wizard if we can't check
        setSetupComplete(false);
      }
    };

    checkSetupStatus();
  }, [isE2ETestMode]);

  useEffect(() => {
    // Initialize auth state to load saved API keys (no UI side-effects)
    dispatch(checkAuth());

    // Check for ENABLE_LOOP_WORKSTATION flag by checking if loopProject API exists
    // This is set at build time via environment variables
    if (window.electronAPI?.loopProject) {
      console.log('[App] Loop Workstation API detected, showing debug panel');
      setShowDebugPanel(true);
    }
  }, [dispatch]);

  // Listen for token limit exceeded events from main process
  useEffect(() => {
    if (!window.electronAPI?.gateway?.onTokenLimitExceeded) return;

    const cleanup = window.electronAPI.gateway.onTokenLimitExceeded((usageInfo) => {
      console.log('[App] Token limit exceeded event received:', usageInfo);

      // Calculate when daily limit resets (roughly)
      const hoursUntilReset = 24 - new Date().getUTCHours();
      const resetTime = hoursUntilReset === 24 ? 'less than an hour' :
                        hoursUntilReset === 1 ? '1 hour' :
                        `${hoursUntilReset} hours`;

      const dailyUsed = usageInfo.daily_used.toLocaleString();
      const dailyLimit = usageInfo.daily_limit.toLocaleString();
      const monthlyUsed = usageInfo.monthly_used.toLocaleString();
      const monthlyLimit = usageInfo.monthly_limit.toLocaleString();

      // Prefer window.showToast (supports action buttons) over the window.toast
      // helper (which drops the action field on the floor — see ToastContext.tsx).
      const showToast = (window as any).showToast;
      if (!showToast) {
        console.error('[App] window.showToast not available!');
        return;
      }

      if (usageInfo.tier === 'free') {
        // Free users: persistent toast with an Upgrade action button.
        // No auto-dismiss because there's a CTA to click.
        showToast({
          type: 'error',
          title: 'Daily Token Limit Reached',
          message:
            `You've used ${dailyUsed} of ${dailyLimit} daily tokens on the Free plan.\n` +
            `Monthly: ${monthlyUsed} / ${monthlyLimit}\n` +
            `Daily limit resets in ~${resetTime}.\n\n` +
            `Upgrade to Paid for ~20x more tokens and 20 Lyria generations per day.`,
          duration: 0,
          action: {
            label: 'Upgrade to Paid',
            onClick: () => {
              window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user');
            },
          },
        });
      } else {
        // Paid users: inform only. They can't upgrade further; wait for reset.
        showToast({
          type: 'warning',
          title: 'Paid Plan Cap Reached',
          message:
            `You've hit the Paid plan safety cap for today.\n` +
            `${dailyUsed} of ${dailyLimit} daily tokens used.\n` +
            `Monthly: ${monthlyUsed} / ${monthlyLimit}\n` +
            `Daily limit resets in ~${resetTime}.`,
          duration: 10000,
        });
      }
      console.log('[App] Token-limit toast shown for tier:', usageInfo.tier);
    });

    return cleanup;
  }, []);

  // Listen for version update available events from main process
  useEffect(() => {
    if (!window.electronAPI?.versionUpdate?.onUpdateAvailable) return;

    const cleanup = window.electronAPI.versionUpdate.onUpdateAvailable((payload) => {
      console.log('[App] Update available:', payload);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const showToast = (window as any).showToast as ((opts: ToastOptions) => void) | undefined;
      if (!showToast) {
        console.error('[App] window.showToast not available for update notification');
        return;
      }

      // S-903 (D-721): Download, plus a Release notes link when the manifest names the notes
      showToast(updateNoticeToast(payload, (url: string) => void window.electronAPI.shell.openExternal(url)));
    });

    return cleanup;
  }, []);

  // Show loading state while checking setup status
  if (setupComplete === null) {
    return (
      <div className="h-screen h-[100dvh] w-full max-w-full overflow-x-hidden flex items-center justify-center bg-sas-bg">
        <div className="text-center px-6 py-5">
          <ArcaneSpinner size="lg" className="mx-auto mb-4" />
          <p className="text-xs font-mono uppercase tracking-[0.2em] text-sas-muted">Loading...</p>
        </div>
      </div>
    );
  }

  // Show setup wizard if setup is not complete
  if (!setupComplete) {
    return (
      <ToastProvider>
        {/* TitleBar must render here too: on Windows/Linux the window is
            frameless, so without it the first-run wizard has no drag region
            or close button. */}
        <div className="h-screen h-[100dvh] w-full max-w-full overflow-x-hidden flex flex-col bg-sas-bg">
          <TitleBar />
          <div className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden">
            <SetupWizardPage onComplete={() => setSetupComplete(true)} />
          </div>
        </div>
        <ToastContainer />
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <ConnectionProvider>
        <BindingProvider>
          <AudioRoutingProvider>
            <EngineProvider>
            <AuthExpiryGuard />
            <ProjectLoadingOverlayWrapper />
            {/* Main app container with retro-futuristic theme */}
            <div className="h-screen h-[100dvh] w-full max-w-full overflow-x-hidden flex flex-col bg-sas-bg scanlines">
              <TitleBar />
              {/* Main console surface - full width */}
              <div className="flex-1 min-w-0 overflow-hidden flex">
                <div className="flex-1 min-w-0 flex flex-col bg-sas-panel border-b border-sas-border overflow-hidden">
                  <Routes>
                    <Route
                      path="/workstation"
                      element={<WorkstationPage />}
                    />
                    <Route
                      path="/tools"
                      element={<ToolValidator />}
                    />
                    <Route
                      path="/"
                      element={<Navigate to="/workstation" />}
                    />
                  </Routes>
                </div>
              </div>
            </div>
            <ToastContainer />
            {/* S-390: the visible command layer — connects to main's CommandGateway; the agent's narrated cursor. */}
            <CommandLayer />
            <RenderLockToastListener />
            <PluginBusyToastListener />
            <DroppedFilesNotice />
            <CorePluginScanToastListener />
            {(window as unknown as { electronAPI?: { __isBrowserShim?: boolean } }).electronAPI?.__isBrowserShim && (
              <><BrowserToastHost autoDismissMs={6000} /><UnreadableProjectNotice /><OtherTabNotice /><UnsavedRecordingNotice /><StorageRoomNotice /><LoadNotice /><WebFxEditor /></>
            )}
            </EngineProvider>
          </AudioRoutingProvider>
        </BindingProvider>
      </ConnectionProvider>
    </ToastProvider>
  );
}

export default App;