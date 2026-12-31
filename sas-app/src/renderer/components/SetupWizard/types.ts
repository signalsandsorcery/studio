// Setup Wizard Types

export type WizardStep = 'welcome' | 'audioEngine' | 'surge' | 'bridge' | 'stemModel' | 'complete';

export interface DependencyStatus {
  audioEngine: {
    status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
    pid?: number;
    port?: number;
    version?: string;
    error?: string;
  };
  surge: {
    installed: boolean;
    builtInDefault?: boolean;
    pluginsDisabled?: boolean;
    loadable: boolean;
    checking: boolean;
    installing: boolean;
    error?: string;
  };
  presets: {
    installed: boolean;
    checking: boolean;
  };
}

export interface WizardStepProps {
  onNext: () => void;
  onBack?: () => void;
  dependencyStatus: DependencyStatus;
  refreshStatus: (options?: { afterSurgeInstall?: boolean }) => Promise<void>;
}

// Persistent state stored in electron-store
export interface WizardPersistentState {
  setupComplete: boolean;
  wizardStarted: boolean;
  lastCompletedStep?: WizardStep;
}
