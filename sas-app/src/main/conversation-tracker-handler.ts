/**
 * Main process handler for conversation tracking
 * Uses the conversation-tracker.js module to write tracking data
 */

import { ipcMain } from 'electron';
import path from 'path';

// ConversationTracker is loaded lazily to avoid side effects at import time
// This is important for the single-instance lock to work correctly
let ConversationTracker: any = null;
let conversationTrackerLoaded = false;

function loadConversationTracker(): void {
  if (conversationTrackerLoaded) return;
  conversationTrackerLoaded = true;

  try {
    // Use absolute path resolution for the conversation tracker
    // In production, __dirname is dist/main, so we go up to dist then to project root
    // In development, __dirname is src/main, so we go up to src then to project root
    const isDev = process.env.NODE_ENV === 'development' || !require('electron').app.isPackaged;
    const trackerPath = isDev
      ? path.join(__dirname, '..', '..', 'conversation-tracker.js')
      : path.join(process.resourcesPath, 'app', 'conversation-tracker.js');
    console.log('[ConversationTracker] Attempting to load from:', trackerPath);
    const trackerModule = require(trackerPath);
    ConversationTracker = trackerModule.ConversationTracker;
    console.log('[ConversationTracker] Module loaded successfully');
  } catch (error) {
    console.error('[ConversationTracker] Failed to load module:', error);
    // Create a dummy tracker to prevent crashes
    ConversationTracker = class {
      sessionName: string;
      conversations: any[];

      constructor(sessionName: string) {
        this.sessionName = sessionName;
        this.conversations = [];
        console.warn('[ConversationTracker] Using dummy tracker due to module load failure');
      }
      trackConversation(data: any) {
        console.log('[ConversationTracker] Dummy track:', data.prompt);
        return { success: true };
      }
      generateActionableReport() {}
      saveFullReport() { return 'dummy-report-path'; }
      calculateComprehensiveMetrics() { return {}; }
    };
  }
}

// Keep track of active sessions
const sessions = new Map<string, any>();

// List of all conversation tracker handler channels - used for cleanup before registration
const CONVERSATION_TRACKER_HANDLERS = [
  'conversation-tracker:track',
  'conversation-tracker:track-loop-generation',
  'conversation-tracker:track-loop-step',
  'conversation-tracker:track-chord-change',
  'conversation-tracker:generate-report',
  'conversation-tracker:get-session-file',
];

export function setupConversationTrackerHandlers() {
  // Load the ConversationTracker module lazily (deferred from import time)
  loadConversationTracker();

  console.log('[ConversationTracker] Setting up IPC handlers');

  // Remove any existing handlers first (defensive against duplicate registration)
  CONVERSATION_TRACKER_HANDLERS.forEach(channel => {
    try {
      ipcMain.removeHandler(channel);
    } catch {
      // Handler didn't exist, that's fine
    }
  });

  // Track a conversation
  ipcMain.handle('conversation-tracker:track', async (event, data) => {
    try {
      console.log('[ConversationTracker] Track request received');

      if (!data || !data.sessionName || !data.conversation) {
        console.error('[ConversationTracker] Invalid data:', data);
        return { success: false, error: 'Invalid data provided' };
      }

      const { sessionName, conversation } = data;

      // Get or create tracker for this session
      let tracker = sessions.get(sessionName);
      if (!tracker) {
        console.log('[ConversationTracker] Creating new tracker for session:', sessionName);
        tracker = new ConversationTracker(sessionName);
        sessions.set(sessionName, tracker);
      }

      // Track the conversation
      const result = tracker.trackConversation(conversation);
      console.log('[ConversationTracker] Tracked conversation:', conversation.prompt);
      return { success: true, result };
    } catch (error: any) {
      console.error('[ConversationTracker] Error tracking conversation:', error);
      return { success: false, error: error.message || 'Unknown error' };
    }
  });

  // Track Loop Workstation generation
  ipcMain.handle('conversation-tracker:track-loop-generation', async (event, data) => {
    try {
      console.log('[ConversationTracker] Loop generation track request received');
      console.log('[ConversationTracker] Data received:', JSON.stringify(data, null, 2));

      const sessionName = 'loop-workstation';

      // Get or create tracker for Loop Workstation
      let tracker = sessions.get(sessionName);
      if (!tracker) {
        console.log('[ConversationTracker] Creating new tracker for Loop Workstation');
        tracker = new ConversationTracker(sessionName);
        console.log('[ConversationTracker] Tracker created, trackingDir:', tracker.trackingDir);
        console.log('[ConversationTracker] Session file:', tracker.sessionFile);
        sessions.set(sessionName, tracker);
      }

      // Track the Loop Workstation generation
      console.log('[ConversationTracker] Calling trackLoopWorkstationGeneration...');
      const result = tracker.trackLoopWorkstationGeneration ?
        tracker.trackLoopWorkstationGeneration(data) :
        tracker.trackConversation(data);
      console.log('[ConversationTracker] Track result:', result);
      console.log('[ConversationTracker] Tracked Loop Workstation generation for track:', data.trackName);
      return { success: true, result };
    } catch (error: any) {
      console.error('[ConversationTracker] Error tracking Loop generation:', error);
      console.error('[ConversationTracker] Error stack:', error.stack);
      return { success: false, error: error.message || 'Unknown error' };
    }
  });

  // Track Loop Workstation step
  ipcMain.handle('conversation-tracker:track-loop-step', async (event, data) => {
    try {
      const sessionName = 'loop-workstation';

      let tracker = sessions.get(sessionName);
      if (!tracker) {
        tracker = new ConversationTracker(sessionName);
        sessions.set(sessionName, tracker);
      }

      const result = tracker.trackLoopWorkstationStep ?
        tracker.trackLoopWorkstationStep(data) :
        tracker.trackConversation(data);
      return { success: true, result };
    } catch (error: any) {
      console.error('[ConversationTracker] Error tracking Loop step:', error);
      return { success: false, error: error.message || 'Unknown error' };
    }
  });

  // Track chord progression change
  ipcMain.handle('conversation-tracker:track-chord-change', async (event, data) => {
    try {
      const sessionName = 'loop-workstation';

      let tracker = sessions.get(sessionName);
      if (!tracker) {
        tracker = new ConversationTracker(sessionName);
        sessions.set(sessionName, tracker);
      }

      const result = tracker.trackChordProgressionChange ?
        tracker.trackChordProgressionChange(data) :
        tracker.trackConversation(data);
      console.log('[ConversationTracker] Tracked chord progression change');
      return { success: true, result };
    } catch (error: any) {
      console.error('[ConversationTracker] Error tracking chord change:', error);
      return { success: false, error: error.message || 'Unknown error' };
    }
  });

  // Generate report for a session
  ipcMain.handle('conversation-tracker:generate-report', async (event, data) => {
    try {
      if (!data || !data.sessionName) {
        return { success: false, error: 'Session name required' };
      }
      
      const { sessionName } = data;
      const tracker = sessions.get(sessionName);
      if (!tracker) {
        return { success: false, error: 'Session not found' };
      }

      // Generate reports
      tracker.generateActionableReport();
      const reportPath = tracker.saveFullReport();
      
      return { 
        success: true, 
        reportPath,
        metrics: tracker.calculateComprehensiveMetrics()
      };
    } catch (error: any) {
      console.error('[ConversationTracker] Error generating report:', error);
      return { success: false, error: error.message || 'Unknown error' };
    }
  });

  // Get session file path
  ipcMain.handle('conversation-tracker:get-session-file', async (event, data) => {
    try {
      if (!data || !data.sessionName) {
        return null;
      }
      
      const { sessionName } = data;
      const tracker = sessions.get(sessionName);
      if (tracker && tracker.sessionFile) {
        return tracker.sessionFile;
      }
      return null;
    } catch (error: any) {
      console.error('[ConversationTracker] Error getting session file:', error);
      return null;
    }
  });

  // Clean up old sessions periodically
  setInterval(() => {
    try {
      const now = Date.now();
      const ONE_HOUR = 60 * 60 * 1000;
      
      for (const [sessionName, tracker] of sessions.entries()) {
        // Remove sessions older than 1 hour with no recent activity
        const lastActivity = tracker.conversations[tracker.conversations.length - 1]?.timestamp;
        if (lastActivity && (now - new Date(lastActivity).getTime()) > ONE_HOUR) {
          sessions.delete(sessionName);
        }
      }
    } catch (error) {
      console.error('[ConversationTracker] Error cleaning up old sessions:', error);
      // Don't rethrow - just log the error
    }
  }, 30 * 60 * 1000); // Check every 30 minutes
}