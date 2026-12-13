/**
 * IPC Tool Client
 *
 * Routes tool calls through Electron IPC to the main-process ToolRegistry.
 * Prefers `tools:*` channels; falls back to legacy `mcp:*` channels for
 * backward compatibility during migration.
 *
 * Communication flow:
 * 1. This client calls window.electronAPI.tools.execute()
 * 2. IPC sends to main process
 * 3. Main process executes tool via ToolRegistry (in-process)
 * 4. Results come back through the same chain
 */
export class IPCMCPClient {
  private _isConnected: boolean = false;

  constructor() {
    this._isConnected = !!(window.electronAPI?.tools || window.electronAPI?.mcp);
    console.log('[IPCToolClient] Constructor - isConnected:', this._isConnected);
  }

  isConnected(): boolean {
    return this._isConnected && !!(window.electronAPI?.tools || window.electronAPI?.mcp);
  }

  isReady(): boolean {
    return this.isConnected();
  }

  async connect(): Promise<void> {
    this._isConnected = !!(window.electronAPI?.tools || window.electronAPI?.mcp);
    if (!this._isConnected) {
      throw new Error('Electron API not available for tool communication');
    }
    console.log('[IPCToolClient] Connected successfully');
  }

  async listTools(_hint?: string): Promise<any[]> {
    try {
      // Prefer new tools:list channel
      if (window.electronAPI?.tools) {
        const result = await window.electronAPI.tools.list();
        if (result?.success && result?.tools) {
          return result.tools;
        }
      }

      // Fallback to legacy mcp:getTools
      if (window.electronAPI?.mcp?.getTools) {
        const result = await window.electronAPI.mcp.getTools();
        if (result?.success && result?.tools) {
          return result.tools;
        }
      }

      return [];
    } catch (error) {
      console.error('Failed to list tools:', error);
      return [];
    }
  }

  async callTool(name: string, args: any, requestId?: string): Promise<any> {
    try {
      // Prefer new tools:execute channel
      if (window.electronAPI?.tools) {
        const result = await window.electronAPI.tools.execute(name, args || {}, requestId);
        console.log(`Tool ${name} executed via tools:execute (Request ID: ${requestId}):`, result);
        return result;
      }

      // Fallback to legacy mcp:execute
      if (window.electronAPI?.mcp) {
        const result = await window.electronAPI.mcp.execute(name, args || {}, requestId);
        console.log(`Tool ${name} executed via mcp:execute (Request ID: ${requestId}):`, result);
        return result;
      }

      throw new Error('Electron API not available');
    } catch (error) {
      console.error(`Error executing tool ${name} (Request ID: ${requestId}):`, error);
      throw error;
    }
  }

  disconnect(): void {
    // Nothing to disconnect with IPC
  }
}

// Singleton instance
let ipcMCPClientInstance: IPCMCPClient | null = null;

export function getIPCMCPClient(): IPCMCPClient {
  if (!ipcMCPClientInstance) {
    ipcMCPClientInstance = new IPCMCPClient();
  }
  return ipcMCPClientInstance;
}

// Export singleton instance as default
const ipcMCPClient = getIPCMCPClient();
export default ipcMCPClient;
