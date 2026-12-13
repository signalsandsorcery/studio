import { ipcMain } from 'electron';
import {
  trackWizardStarted,
  trackWizardCompleted,
  trackWizardStep,
  trackSignupGateShown,
  trackSignupBrowserAbandoned,
} from '../services/analytics';

/**
 * Analytics IPC handlers — allow the renderer to record wizard / signup
 * funnel events. Extracted verbatim from setup-handlers.ts (god-file split W8).
 */
export function registerAnalyticsHandlers(): void {
  // Analytics handlers - allow renderer to track events
  ipcMain.handle('analytics:wizard-started', () => {
    trackWizardStarted();
    return { success: true };
  });

  ipcMain.handle('analytics:wizard-completed', () => {
    trackWizardCompleted();
    return { success: true };
  });

  ipcMain.handle('analytics:wizard-step', (_event, step: string) => {
    trackWizardStep(step);
    return { success: true };
  });

  ipcMain.handle('analytics:signup-gate-shown', (_event, variant?: string) => {
    trackSignupGateShown(variant === 'reauth' ? 'reauth' : 'signup');
    return { success: true };
  });

  ipcMain.handle('analytics:signup-browser-abandoned', () => {
    trackSignupBrowserAbandoned();
    return { success: true };
  });

  console.log('[Setup] ✓ analytics handlers registered');
}
