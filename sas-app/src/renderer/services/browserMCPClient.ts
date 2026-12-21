export class BrowserMCPClient {
  private ws: WebSocket | null = null;
  private connected: boolean = false;
  private pendingRequests: Map<string, { resolve: (...args: any[]) => any; reject: (...args: any[]) => any }> = new Map();
  private requestId: number = 0;

  constructor(
    private url: string = 'ws://localhost:8765/mcp',
    private authToken: string = 'dummy-token'
  ) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        console.log(`Connecting to MCP relay at ${this.url}`);
        this.ws = new WebSocket(this.url);

        this.ws.onopen = () => {
          console.log('WebSocket connected, authenticating...');
          // Send auth message
          this.ws!.send(JSON.stringify({
            type: 'auth',
            token: this.authToken
          }));
        };

        this.ws.onmessage = (event) => {
          try {
            const message = JSON.parse(event.data);
            
            if (message.type === 'auth_success') {
              console.log('MCP relay authenticated successfully');
              this.connected = true;
              resolve();
            } else if (message.type === 'auth_failed') {
              const error = new Error(`Authentication failed: ${message.error || 'Unknown error'}`);
              reject(error);
            } else if (message.type === 'response' && message.id) {
              // Handle RPC responses
              const pending = this.pendingRequests.get(message.id);
              if (pending) {
                this.pendingRequests.delete(message.id);
                if (message.error) {
                  pending.reject(new Error(message.error));
                } else {
                  pending.resolve(message.result);
                }
              }
            }
          } catch (error) {
            console.error('Error parsing WebSocket message:', error);
          }
        };

        this.ws.onerror = (error) => {
          console.error('WebSocket error:', error);
          if (!this.connected) {
            reject(error);
          }
        };

        this.ws.onclose = () => {
          console.log('WebSocket disconnected');
          this.connected = false;
          
          // Reject all pending requests
          for (const [, pending] of this.pendingRequests) {
            pending.reject(new Error('Connection closed'));
          }
          this.pendingRequests.clear();
        };

      } catch (error) {
        reject(error);
      }
    });
  }

  async execute(method: string, params: any = {}): Promise<any> {
    if (!this.connected || !this.ws) {
      throw new Error('Not connected to MCP relay');
    }

    const id = `req_${++this.requestId}`;
    
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      
      const request = {
        type: 'command',
        id,
        method,
        params
      };
      
      console.log('Sending MCP command:', request);
      this.ws!.send(JSON.stringify(request));
      
      // Set timeout for request
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('Request timeout'));
        }
      }, 30000); // 30 second timeout
    });
  }

  async listTools(_hint?: string): Promise<any[]> {
    const electronAPI = (window as unknown as { electronAPI?: { tools?: { list: () => Promise<any> }; mcp?: { getTools: () => Promise<any> } } }).electronAPI;
    // Prefer new tools:list channel
    if (electronAPI?.tools) {
      const result = await electronAPI.tools.list();
      if (result?.success && result?.tools) {
        return result.tools;
      }
      return [];
    }

    // Fallback to legacy mcp:getTools
    if (electronAPI?.mcp) {
      const result = await electronAPI.mcp.getTools();
      if (result?.success && result?.tools) {
        return result.tools;
      }
      return [];
    }

    // In browser mode, use WebSocket
    const result = await this.execute('tools/list', {});
    return result.tools || [];
  }

  async callTool(name: string, args: any, requestId?: string): Promise<any> {
    try {
      const electronAPI = (window as unknown as { electronAPI?: { tools?: { execute: (n: string, a: any, r?: string) => Promise<any> }; mcp?: { execute: (n: string, a: any, r?: string) => Promise<any> } } }).electronAPI;
      // Prefer new tools:execute channel
      if (electronAPI?.tools) {
        const result = await electronAPI.tools.execute(name, args || {}, requestId);
        console.log(`Tool ${name} executed via tools:execute (Request ID: ${requestId}):`, result);
        return result;
      }

      // Fallback to legacy mcp:execute
      if (electronAPI?.mcp) {
        const result = await electronAPI.mcp.execute(name, args || {}, requestId);
        console.log(`Tool ${name} executed via mcp:execute (Request ID: ${requestId}):`, result);
        return result;
      }

      // In browser mode, use WebSocket
      const result = await this.execute(name, args || {});
      console.log(`Tool ${name} executed via WebSocket (Request ID: ${requestId}):`, result);
      return result;
    } catch (error) {
      console.error(`Error executing tool ${name} (Request ID: ${requestId}):`, error);
      throw error;
    }
  }

  disconnect() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }
}

// Singleton instance
let browserMCPClientInstance: BrowserMCPClient | null = null;

export function getBrowserMCPClient(): BrowserMCPClient {
  if (!browserMCPClientInstance) {
    browserMCPClientInstance = new BrowserMCPClient();
  }
  return browserMCPClientInstance;
}

// Export singleton instance
const browserMCPClient = getBrowserMCPClient();
export default browserMCPClient;

// Initialize browser API compatibility layer
// DISABLED: This was interfering with the real Electron API
// Only enable this code when running in pure browser mode (no Electron)
/*
if (typeof window !== 'undefined' && !window.electronAPI) {
  // Create a mock electronAPI for browser mode
  (window as any).electronAPI = {
    mcp: {
      execute: async (method: string, params: any) => {
        const client = getBrowserMCPClient();
        if (!client.isConnected()) {
          await client.connect();
        }
        return client.execute(method, params);
      }
    },
    store: {
      get: async (key: string) => {
        return localStorage.getItem(key);
      },
      set: async (key: string, value: any) => {
        localStorage.setItem(key, JSON.stringify(value));
      },
      delete: async (key: string) => {
        localStorage.removeItem(key);
      }
    },
    showOpenDialog: async () => {
      // Mock implementation for browser
      return { canceled: true, filePaths: [] };
    },
    getAuthToken: async () => {
      // Use environment variable or dummy token
      return process.env.REACT_APP_MCP_AUTH_TOKEN || 'dummy-token';
    }
  };

  // Auto-connect on load
  getBrowserMCPClient().connect().catch(console.error);
}
*/