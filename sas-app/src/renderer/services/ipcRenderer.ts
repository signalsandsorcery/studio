// Type-safe wrapper for Electron IPC renderer
// This file provides a unified interface that matches the standard Electron IPC pattern

interface IpcRenderer {
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  on: (channel: string, listener: (event: any, ...args: any[]) => void) => void;
  off: (channel: string, listener: (event: any, ...args: any[]) => void) => void;
  once: (channel: string, listener: (event: any, ...args: any[]) => void) => void;
}

// Create a wrapper that provides a standard IPC interface
const createIpcRenderer = (): IpcRenderer => {
  const api = (window as any).electronAPI;
  
  if (!api) {
    console.warn('Electron API not available');
    return {
      invoke: async () => null,
      on: () => {},
      off: () => {},
      once: () => {},
    };
  }

  // Map our structured API to standard IPC channels
  const channelMap: Record<string, (...args: any[]) => Promise<any>> = {
    // Store
    'store:get': (key: string) => api.store.get(key),
    'store:set': (key: string, value: any) => api.store.set(key, value),
    'store:delete': (key: string) => api.store.delete(key),
    'store:clear': () => api.store.clear(),
    
    // Settings (alias for store)
    'settings:get': () => api.store.get('settings').then((s: any) => s || {}),
    'settings:set': (settings: any) => {
      return api.store.get('settings').then((current: any) => {
        return api.store.set('settings', { ...current, ...settings });
      });
    },
    
    // MCP
    'mcp:execute': (method: string, params: any) => api.mcp.execute(method, params),
    
    // Window
    'window:minimize': () => api.window.minimize(),
    'window:maximize': () => api.window.maximize(),
    'window:close': () => api.window.close(),
    
    // Connection
    'connection:status': () => api.connection.status(),
    'connection:reconnect': (service: string) => api.connection.reconnect(service),
    
    // Setup handlers (these need to be added to preload)
    'setup:check-surge-xt': () => Promise.resolve({ installed: false }),
    'setup:install-surge-xt': () => Promise.resolve({ success: false }),
    'dialog:select-directory': () => Promise.resolve(null),
    'open:external': () => Promise.resolve(),
  };

  // Event listeners mapping
  const eventMap: Record<string, (callback: (...args: any[]) => any) => void> = {
    'mcp:status-change': api.mcp?.onStatusChange || (() => {}),
    'mcp:error': api.mcp?.onError || (() => {}),
    'connection:status-change': api.connection?.onStatusChange || (() => {}),
    'connection:error': api.connection?.onError || (() => {}),
  };

  return {
    invoke: async (channel: string, ...args: any[]) => {
      const handler = channelMap[channel];
      if (handler) {
        return handler(...args);
      }
      console.warn(`No handler for channel: ${channel}`);
      return null;
    },
    
    on: (channel: string, listener: (event: any, ...args: any[]) => void) => {
      const handler = eventMap[channel];
      if (handler) {
        handler((...args: any[]) => listener(null, ...args));
      } else {
        console.warn(`No event handler for channel: ${channel}`);
      }
    },
    
    off: () => {
      // Not implemented in current preload
      console.warn('off() not implemented');
    },
    
    once: () => {
      // Not implemented in current preload
      console.warn('once() not implemented');
    },
  };
};

export const ipcRenderer = createIpcRenderer();