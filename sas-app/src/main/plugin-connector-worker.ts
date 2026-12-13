/**
 * Plugin Connector Worker v2 - PIID-based registration
 * 
 * Major changes:
 * - Uses project/track/FX GUIDs for persistent identity
 * - Registers with routing block containing GUIDs
 * - Efficient change detection using GetProjectStateChangeCount
 * - No more order-based instance matching
 */

import * as net from 'net';
import * as path from 'path';

// Type definitions
interface RoutingInfo {
  project_guid: string;
  track_guid: string;
  fx_guid: string;
  fx_slot: number;
  track_index: number;
  track_name?: string;
  fx_name?: string;
}

interface BrokerMessage {
  type: string;
  [key: string]: any;
}

interface CommandMessage extends BrokerMessage {
  type: 'command';
  command: {
    op: string;
    request_id?: string;
    preset?: string;
    param_id?: number;
    value?: number;
    [key: string]: any;
  };
}

interface RegisterMessage extends BrokerMessage {
  type: 'register';
  protocol_version: string;
  plugin_sig: string;
  plugin_type: string;
  plugin_version: string;
  routing: RoutingInfo;
  capabilities: string[];
}

interface StatusInfo {
  connected: boolean;
  plugins: number;
  tracks: string[];
  piids: string[];
}

interface TrackInfo {
  index: number;
  name: string;
}

interface FXInfo {
  index: number;
  name: string;
  guid: string;
}

// Load the bridge from the compiled MCP server
const bridgePath = path.join(__dirname, '..', '..', 'dist', 'mcp-server', 'bridge', 'improved-bridge');
const { improvedBridge } = require(bridgePath);

class PluginSimulatorV2 {
  private routing: RoutingInfo;
  private trackName: string;
  private trackIndex: number;
  private piid: string;
  private pluginSig: string;
  private socket: net.Socket | null = null;
  private isConnected: boolean = false;
  private isPaired: boolean = false;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay: number = 500; // Start with 500ms
  private readonly maxReconnectDelay: number = 5000; // Max 5 seconds

  constructor(routing: RoutingInfo, trackName: string) {
    this.routing = routing;
    this.trackName = trackName;
    this.trackIndex = routing.track_index;
    this.piid = `${routing.project_guid}/${routing.track_guid}/${routing.fx_guid}`;
    this.pluginSig = this.generateSignature();
  }
  
  private generateSignature(): string {
    // Generate ephemeral signature for this session
    const random = Math.random().toString(36).substring(2, 15);
    return `sim-${Date.now()}-${random}`;
  }
  
  async connect(): Promise<void> {
    if (this.isConnected) return;
    
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Connection timeout'));
      }, 5000);
      
      // Use the same socket path as SmartBroker (named pipe on Windows)
      const socketPath = process.platform === 'win32'
        ? '\\\\.\\pipe\\sas-plugin-router'
        : '/tmp/sas-plugin-router.sock';
      this.socket = net.createConnection(socketPath, () => {
        clearTimeout(timeout);
        this.isConnected = true;
        this.reconnectDelay = 500; // Reset delay on successful connect
        
        // Send registration with routing information (v1.1.0 protocol)
        const registerMsg: RegisterMessage = {
          type: 'register',
          protocol_version: '1.1.0',
          plugin_sig: this.pluginSig,
          plugin_type: 'surge_xt',
          plugin_version: '1.6.0',
          routing: this.routing,
          capabilities: ['presets', 'params']
        };
        this.send(registerMsg);
        
        console.log(`[Plugin ${this.piid}] Registered with broker`);
        
        // Start heartbeat to prevent timeout
        this.startHeartbeat();
        
        resolve();
      });
      
      this.socket!.on('data', (data: Buffer) => {
        const lines = data.toString().split('\n');
        for (const line of lines) {
          if (line.trim()) {
            try {
              const msg = JSON.parse(line) as BrokerMessage;
              this.handleMessage(msg);
            } catch (e) {
              // Ignore parse errors
            }
          }
        }
      });
      
      this.socket!.on('error', (err: Error) => {
        clearTimeout(timeout);
        this.isConnected = false;
        if (!this.isConnected) {
          reject(err);
        }
        this.scheduleReconnect();
      });
      
      this.socket!.on('close', () => {
        this.isConnected = false;
        this.isPaired = false;
        this.stopHeartbeat();
        this.scheduleReconnect();
      });
    });
  }
  
  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      console.log(`[Plugin ${this.piid}] Attempting reconnect...`);
      this.connect().catch(err => {
        console.error(`[Plugin ${this.piid}] Reconnect failed:`, err.message);
        // Exponential backoff
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
      });
    }, this.reconnectDelay);
  }
  
  private startHeartbeat(): void {
    // Send heartbeat every 5 seconds (broker timeout is 15s)
    this.heartbeatInterval = setInterval(() => {
      if (this.isConnected) {
        this.send({
          type: 'heartbeat',
          plugin_sig: this.pluginSig
        });
      }
    }, 5000);
  }
  
  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }
  
  private send(msg: BrokerMessage): void {
    if (this.socket && this.isConnected) {
      this.socket.write(JSON.stringify(msg) + '\n');
    }
  }
  
  private async handleMessage(msg: BrokerMessage): Promise<void> {
    console.error(`[Plugin ${this.piid}] Received message type: ${msg.type}`);
    
    switch (msg.type) {
      case 'register_ack':
        console.log(`[Plugin ${this.piid}] Registration acknowledged`);
        console.error(`[Plugin ${this.piid}] Registration acknowledged`);
        break;
        
      case 'paired':
        this.isPaired = true;
        console.log(`[Plugin ${this.piid}] Paired with assistant`);
        console.error(`[Plugin ${this.piid}] Paired with assistant`);
        break;
        
      case 'command':
        console.error(`[Plugin ${this.piid}] Received command message, calling handleCommand`);
        await this.handleCommand((msg as CommandMessage).command);
        break;
        
      default:
        console.error(`[Plugin ${this.piid}] Unknown message type: ${msg.type}`);
    }
  }
  
  private async handleCommand(cmd: CommandMessage['command']): Promise<void> {
    console.log(`[Plugin ${this.piid}] Executing command:`, cmd.op);
    console.error(`[Plugin ${this.piid}] Executing command:`, cmd.op, 'with data:', JSON.stringify(cmd));
    
    try {
      switch (cmd.op) {
        case 'set_preset':
        case 'load_preset': {  // Support both formats
          // Send preset change via bridge
          const result = await improvedBridge.callLua('TrackFX_SetPreset', [
            this.trackIndex,
            this.routing.fx_slot,
            cmd.preset
          ]);

          // Send response back through broker
          this.send({
            type: 'command_response',
            request_id: cmd.request_id,
            success: result.ok,
            error: result.error
          });
          break;
        }

        case 'set_param': {
          // Set parameter via bridge
          const paramResult = await improvedBridge.callLua('TrackFX_SetParam', [
            this.trackIndex,
            this.routing.fx_slot,
            cmd.param_id,
            cmd.value
          ]);
          
          this.send({
            type: 'command_response',
            request_id: cmd.request_id,
            success: paramResult.ok,
            error: paramResult.error
          });
          break;
        }
          
        default:
          console.error(`[Plugin ${this.piid}] Unknown command:`, cmd.op);
      }
    } catch (err) {
      console.error(`[Plugin ${this.piid}] Command error:`, err);
      this.send({
        type: 'command_response',
        request_id: cmd.request_id,
        success: false,
        error: (err as Error).message
      });
    }
  }
  
  disconnect(): void {
    console.log(`[Plugin ${this.piid}] Disconnecting...`);
    
    // Send goodbye message
    if (this.isConnected) {
      this.send({
        type: 'goodbye',
        plugin_sig: this.pluginSig
      });
    }
    
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.isConnected = false;
    this.isPaired = false;
  }

  getTrackName(): string {
    return this.trackName;
  }
}

class PluginConnectorWorkerV2 {
  private plugins = new Map<string, PluginSimulatorV2>(); // PIID -> PluginSimulator
  private checkInterval: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private lastStateCount: number = -1;
  private projectGuid: string | null = null;

  async start(): Promise<void> {
    console.log('[PluginConnectorV2] Starting...');
    console.log('[PluginConnectorV2] Process PID:', process.pid);
    console.log('[PluginConnectorV2] Start time:', new Date().toISOString());
    
    // Disconnect any existing plugins first (cleanup)
    for (const plugin of this.plugins.values()) {
      plugin.disconnect();
    }
    this.plugins.clear();
    
    // Initialize bridge
    await improvedBridge.initialize();
    console.log('[PluginConnectorV2] Bridge initialized');
    
    // Get project GUID
    const projResult = await improvedBridge.callLua('GetProjectGUID', []);
    if (projResult.ok) {
      this.projectGuid = projResult.guid;
      console.log('[PluginConnectorV2] Project GUID:', this.projectGuid);
    }
    
    // Start monitoring for Surge instances
    this.isRunning = true;
    this.startMonitoring();
    
    // Handle shutdown
    process.on('SIGINT', () => this.stop());
    process.on('SIGTERM', () => this.stop());
  }
  
  private startMonitoring(): void {
    // Check for changes immediately
    this.checkForChanges();
    
    // Then check periodically
    this.checkInterval = setInterval(() => {
      if (this.isRunning) {
        this.checkForChanges();
      }
    }, 2000); // Check every 2 seconds
  }
  
  private async checkForChanges(): Promise<void> {
    try {
      // Use GetProjectStateChangeCount for efficient change detection
      const countResult = await improvedBridge.callLua('GetProjectStateChangeCount', []);
      if (!countResult.ok) return;
      
      const currentCount = countResult.count;
      
      // Skip if nothing changed
      if (currentCount === this.lastStateCount) {
        return;
      }
      
      this.lastStateCount = currentCount;
      console.log('[PluginConnectorV2] Project state changed, scanning for Surge instances...');
      
      // Scan for Surge instances
      await this.scanForSurgeInstances();
      
    } catch (err) {
      console.error('[PluginConnectorV2] Check error:', err);
    }
  }
  
  private async scanForSurgeInstances(): Promise<void> {
    // Get all tracks
    const result = await improvedBridge.callLua('GetAllTracksInfo', []);
    if (!result.ok || !result.tracks) {
      return;
    }
    
    // Find all Surge instances with their GUIDs
    const foundInstances = new Map<string, { routing: RoutingInfo; trackName: string }>(); // PIID -> info
    
    for (const track of result.tracks as TrackInfo[]) {
      // Get track GUID
      const trackGuidResult = await improvedBridge.callLua('GetTrackGUID', [track.index]);
      if (!trackGuidResult.ok) continue;
      
      const trackGuid = trackGuidResult.guid;
      
      // Get all FX on this track with GUIDs
      const fxResult = await improvedBridge.callLua('GetTrackFXWithGUIDs', [track.index]);
      if (!fxResult.ok || !fxResult.fx) continue;
      
      // Find Surge instances
      for (const fx of fxResult.fx as FXInfo[]) {
        if (fx.name && fx.name.includes('Surge XT')) {
          const routing: RoutingInfo = {
            project_guid: this.projectGuid!,
            track_guid: trackGuid,
            fx_guid: fx.guid,
            fx_slot: fx.index,
            track_index: track.index
          };
          
          const piid = `${routing.project_guid}/${routing.track_guid}/${routing.fx_guid}`;
          foundInstances.set(piid, {
            routing,
            trackName: track.name
          });
          
          console.log(`[PluginConnectorV2] Found Surge on track ${track.index} "${track.name}", PIID: ${piid}`);
        }
      }
    }
    
    // Remove plugins that no longer exist
    for (const [piid, plugin] of this.plugins) {
      if (!foundInstances.has(piid)) {
        console.log(`[PluginConnectorV2] Surge removed, disconnecting: ${piid}`);
        plugin.disconnect();
        this.plugins.delete(piid);
      }
    }
    
    // Add new plugins
    for (const [piid, info] of foundInstances) {
      if (!this.plugins.has(piid)) {
        console.log(`[PluginConnectorV2] New Surge found, connecting: ${piid}`);
        const plugin = new PluginSimulatorV2(info.routing, info.trackName);
        
        try {
          await plugin.connect();
          this.plugins.set(piid, plugin);
          console.log(`[PluginConnectorV2] Connected plugin for PIID: ${piid}`);
        } catch (err) {
          console.error(`[PluginConnectorV2] Failed to connect plugin:`, (err as Error).message);
        }
      }
    }
    
    // Send status update
    this.sendStatus();
  }
  
  private sendStatus(): void {
    const status: StatusInfo = {
      connected: true,
      plugins: this.plugins.size,
      tracks: Array.from(this.plugins.values()).map(p => p.getTrackName()),
      piids: Array.from(this.plugins.keys())
    };
    
    // Send as formatted output that parent process can parse
    console.log('STATUS:' + JSON.stringify(status));
  }
  
  async stop(): Promise<void> {
    console.log('[PluginConnectorV2] Stopping...');
    this.isRunning = false;
    
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    
    // Disconnect all plugins
    for (const plugin of this.plugins.values()) {
      plugin.disconnect();
    }
    this.plugins.clear();
    
    console.log('[PluginConnectorV2] Stopped');
    process.exit(0);
  }
}

// Start the worker
const worker = new PluginConnectorWorkerV2();
worker.start().catch(err => {
  console.error('[PluginConnectorV2] Fatal error:', err);
  process.exit(1);
});