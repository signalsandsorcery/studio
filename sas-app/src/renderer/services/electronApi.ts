// Electron API compatibility layer
// This provides a unified interface that works both in Electron and web browser

interface ElectronAPI {
  gateway: {
    getUser: () => Promise<any>;
    getUsage: () => Promise<any>;
  };
  connection: {
    status: () => Promise<any>;
    onStatusChange: (callback: (status: any) => void) => void;
    onError: (callback: (error: any) => void) => void;
    reconnect: (service: 'mcp' | 'api') => Promise<void>;
  };
  store: {
    get: (key: string) => Promise<any>;
    set: (key: string, value: any) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
  tools?: {
    execute: (method: string, params?: any, requestId?: string) => Promise<any>;
    list: () => Promise<any>;
  };
  mcp: {
    initialize: () => Promise<{ success: boolean }>;
    getStatus: () => Promise<any>;
    callTool: (tool: string, params: any) => Promise<any>;
    onStatusChange: (callback: (status: any) => void) => void;
    onError: (callback: (error: any) => void) => void;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    setProvider: (provider: string) => Promise<{ success: boolean; provider: string }>;
    execute: (method: string, params: any) => Promise<any>;
    getTools?: () => Promise<any>;
    getToolMismatches?: () => Promise<any>;
    getToolValidationReport?: () => Promise<any>;
    exportToolMappings?: () => Promise<any>;
  };
  toast?: {
    show: (options: {
      type?: 'success' | 'error' | 'warning' | 'info';
      title: string;
      message?: string;
      duration?: number;
    }) => Promise<{ success: boolean }>;
    onShow: (callback: (options: any) => void) => () => void;
  };
  onMCPStatus: (callback: (status: any) => void) => void;
  onMCPTracking?: (callback: (event: any, data: any) => void) => void;
  removeAllListeners: (channel: string) => void;
  synthTrack?: {
    loadToEngine: (sceneId?: string) => Promise<{
      success: boolean;
      tracksLoaded: number;
      totalTracks?: number;
      error?: string;
      errors?: string[];
      missingPlugins?: Array<{
        pluginId: string;
        requiresRuntime: boolean;
        trackIds: string[];
        audioTrackIds: string[];
      }>;
    }>;
  };
  audioDevice?: {
    list: () => Promise<{
      devices: Array<{
        id: string;
        name: string;
        isDefault: boolean;
        isEnabled: boolean;
      }>;
      error?: string;
    }>;
  };
}

// Mock implementation for web browser
/** The browser fallback store's key prefix; values from before #591 sit under the legacy one (the app's first name). */
const STORE_PREFIX = 'sas-';
const LEGACY_STORE_PREFIX = 'reaper-chat-'; // read-only compatibility: a true use, kept

const webAPI: ElectronAPI = {
  gateway: {
    getUser: async () => {
      throw new Error('Gateway not available in browser mode');
    },
    getUsage: async () => {
      throw new Error('Gateway not available in browser mode');
    }
  },
  connection: {
    status: async () => ({
      mcp: 'connected',
      api: 'connected'
    }),
    onStatusChange: (_callback) => {
      // Mock status - in production this would poll the API
      // setTimeout(() => callback({ mcp: 'connected', api: 'connected' }), 1000);
      return () => {}; // Return cleanup function
    },
    onError: (_callback) => {
      // No-op for web
      return () => {}; // Return cleanup function
    },
    reconnect: async (service) => {
      console.log(`Reconnecting ${service}...`);
    }
  },
  store: {
    get: async (key: string) => {
      try {
        // #591: the browser fallback's keys were prefixed with the app's first name; a value kept under the old
        // prefix is read once and moved, so nothing stored is lost.
        let value = localStorage.getItem(`${STORE_PREFIX}${key}`);
        if (value === null) {
          value = localStorage.getItem(`${LEGACY_STORE_PREFIX}${key}`);
          if (value !== null) {
            localStorage.setItem(`${STORE_PREFIX}${key}`, value);
            localStorage.removeItem(`${LEGACY_STORE_PREFIX}${key}`);
          }
        }
        return value ? JSON.parse(value) : null;
      } catch {
        return null;
      }
    },
    set: async (key: string, value: any) => {
      localStorage.setItem(`${STORE_PREFIX}${key}`, JSON.stringify(value));
    },
    delete: async (key: string) => {
      localStorage.removeItem(`${STORE_PREFIX}${key}`);
      localStorage.removeItem(`${LEGACY_STORE_PREFIX}${key}`);
    }
  },
  mcp: {
    initialize: async () => ({ success: true }),
    getStatus: async () => ({ connected: true }),
    callTool: async (tool, params) => {
      console.log('Calling tool:', tool, params);
      return { success: true };
    },
    onStatusChange: (_callback) => {
      // Mock status updates
      // setTimeout(() => callback({ connected: true }), 500);
      return () => {}; // Return cleanup function
    },
    onError: (_callback) => {
      // No-op for web
      return () => {}; // Return cleanup function
    },
    start: async () => {
      console.log('Starting MCP (mock)');
    },
    stop: async () => {
      console.log('Stopping MCP (mock)');
    },
    setProvider: async (provider: string) => {
      console.log('Setting LLM provider (mock):', provider);
      return { success: true, provider };
    },
    execute: async (method, params) => {
      console.log('Executing MCP command:', method, params);
      
      // Import and use the browser MCP client
      const { getBrowserMCPClient } = await import('./browserMCPClient');
      const client = getBrowserMCPClient();
      
      // Connect if not already connected
      if (!client.isConnected()) {
        await client.connect();
      }
      
      // Execute the command
      return await client.execute(method, params);
    }
  },
  onMCPStatus: (_callback) => {
    // Mock status
    // setTimeout(() => callback({ connected: true }), 500);
    return () => {}; // Return cleanup function
  },
  onMCPTracking: (_callback) => {
    // Mock tracking events
    console.log('MCP tracking listener registered (mock)');
    return () => {}; // Return cleanup function
  },
  removeAllListeners: (_channel) => {
    // console.log(`Removing listeners for ${channel}`);
  },
  synthTrack: {
    loadToEngine: async (_sceneId?: string) => {
      console.log('Loading synth tracks to engine (mock)');
      return { success: true, tracksLoaded: 0 };
    }
  },
  audioDevice: {
    list: async () => {
      console.log('Listing audio devices (mock)');
      return {
        devices: [
          { id: 'mock-default', name: 'Default Output', isDefault: true, isEnabled: true }
        ]
      };
    }
  }
};

// Export the appropriate API based on environment
export const electronAPI = (window as any).electronAPI || webAPI;

// Only attach mock API to window if we're not in Electron
// The real electronAPI is set by the preload script
// Don't overwrite it!