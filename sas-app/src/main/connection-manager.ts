import { logger } from '../utils/logger';
import { pluginConnector } from './plugin-connector';
import { projectBindingService } from '../music-engine/services/project-binding-service';
import { TypedEventEmitter, type EventMap } from '../types/typed-event-emitter';
import type { ConnectionManagerEvents } from '../types/event-types';
import { getAudioEngineManager } from './services/audio-engine-manager';

export interface ConnectionStatus {
  bridge: 'connected' | 'connecting' | 'disconnected' | 'error';
  pluginConnector?: {
    running: boolean;
    connected: boolean;
    plugins: number;
    tracks: string[];
  };
  project?: {
    guid: string;
    name: string;
    compositionId?: string;
    bindingStatus?: 'bound' | 'unbound' | 'orphaned';
    syncStatus?: {
      inSync: boolean;
      issues: string[];
    };
  };
  lastError?: {
    service: 'bridge' | 'plugin-connector';
    message: string;
    timestamp: number;
  };
}

export class ConnectionManager extends TypedEventEmitter<ConnectionManagerEvents> {
  private destroyed = false;
  private readonly unsubscribe: Array<() => void> = [];

  private listen<T extends EventMap, K extends keyof T & string>(emitter: TypedEventEmitter<T>, event: K, callback: T[K]): void {
    emitter.on(event, callback);
    this.unsubscribe.push(() => emitter.off(event, callback));
  }
  private status: ConnectionStatus = {
    bridge: 'disconnected'
  };
  /** S-327: unsubscribes from AudioEngineManager's health ticks (the app's one health timer). */
  private stopHealthTicks?: () => void;
  private lastBridgePingTime = 0;
  private consecutiveBridgeFailures = 0;
  // Grace period: require 2 consecutive failures before marking as disconnected
  // This prevents flickering when the engine link has brief hiccups
  private readonly BRIDGE_FAILURE_THRESHOLD = 2;

  constructor() {
    super();
    this.setupProjectBinding();
    // Plugin connector will be set up in initialize() method
  }

  private setupPluginConnector() {
    // DISABLED: Plugin connector creates simulated plugins
    // We only want real Surge v1.32.0+ plugins that connect via TCP on port 33456
    // The routing_update mechanism in surge-router-service handles PIID assignment
    logger.info('Plugin connector disabled - using real Surge TCP connections only', 'ConnectionManager');
    
    // Set status to indicate it's intentionally disabled
    this.status.pluginConnector = {
      running: false,
      connected: false,
      plugins: 0,
      tracks: []
    };
  }

  private setupProjectBinding() {
    // S-591C (ProjectBindingService split, step 3): the legacy binding store and its initialize() are gone. Its
    // 'bound' / 'unbound' / 'synced' / 'out-of-sync' listeners went with them: nothing emits those events (the only
    // emitter was the legacy setCurrentProject, which had no production caller), and their handler read the retired
    // store's getSyncStatus.

    // Forward structure violation events to renderer
    this.listen(projectBindingService, 'structure-violation', (data) => {
      if (this.destroyed) return;
      logger.warn(`Structure violation: ${data.issues.join(', ')}`, 'ConnectionManager');
      this.emit('structure-violation', data);
    });

    this.listen(projectBindingService, 'structure-valid', () => {
      if (this.destroyed) return;
      logger.info('Structure is now valid', 'ConnectionManager');
      this.emit('structure-valid');
    });
  }

  private updateStatus(service: 'bridge', status: ConnectionStatus['bridge']) {
    if (this.destroyed) return;
    const oldStatus = this.status[service];
    this.status[service] = status;

    if (oldStatus !== status) {
      // Clear error if service is now connected
      if (status === 'connected') {
        // Clear the last error if it was for this service
        if (this.status.lastError?.service === service) {
          this.status.lastError = undefined;
        }
      }

      this.emit('status-change', this.status);
    }
  }

  private setError(service: 'bridge' | 'plugin-connector', message: string) {
    if (this.destroyed) return;
    this.status.lastError = {
      service,
      message,
      timestamp: Date.now()
    };
    this.emit('error', this.status.lastError);
  }

  /**
   * @param forceCheck bypass the local 3s rate limit.
   * @param maxPingAgeMs accept an engine ping this recently completed instead
   *   of opening another socket. Only the periodic poller passes this: its
   *   question is "is it still up?", which a seconds-old answer settles.
   *   One-shot checks that gate a decision (startup, a reconnect)
   *   leave it 0 so they never read a pre-transition result.
   */
  async checkBridgeConnection(forceCheck = false, maxPingAgeMs = 0): Promise<void> {
    if (this.destroyed) return;
    try {
      // Rate limit bridge pings to avoid overwhelming the system
      const now = Date.now();
      if (!forceCheck && (now - this.lastBridgePingTime) < 3000) {
        return; // Skip if checked within last 3 seconds
      }
      this.lastBridgePingTime = now;

      // Check audio engine connection (the legacy engine mode). S-327: over the shared engine link — no
      // socket of its own (a fresh one only when there is no live link).
      const audioEngineManager = getAudioEngineManager();
      const isAlive = await audioEngineManager.ping({ maxAgeMs: maxPingAgeMs, sharedLink: true });
      if (this.destroyed) return;
      this.applyBridgeLiveness(isAlive);
    } catch (error) {
      if (this.destroyed) return;
      logger.error('Bridge connection check failed', error as Error, 'ConnectionManager');

      // Increment failure counter and only mark as error if threshold reached
      this.consecutiveBridgeFailures++;
      if (this.consecutiveBridgeFailures >= this.BRIDGE_FAILURE_THRESHOLD) {
        this.updateStatus('bridge', 'error');
        this.setError('bridge', error instanceof Error ? error.message : 'Unknown error');
      }
    }
  }

  /** One liveness answer for the engine bridge (a check of ours, or a tick of the engine's health timer). */
  private applyBridgeLiveness(isAlive: boolean): void {
    if (this.destroyed) return;
    if (isAlive) {
      // Audio engine is responding - bridge is connected
      this.consecutiveBridgeFailures = 0;
      this.updateStatus('bridge', 'connected');
    } else {
      // Audio engine not responding
      this.consecutiveBridgeFailures++;
      if (this.consecutiveBridgeFailures >= this.BRIDGE_FAILURE_THRESHOLD) {
        this.updateStatus('bridge', 'disconnected');
        // Don't set error here - audio engine status is shown separately
      }
      // Don't schedule reconnect - audio engine manager handles its own lifecycle
    }
  }

  async initialize(): Promise<void> {
    if (this.destroyed) return;
    // Check bridge connection
    try {
      await this.checkBridgeConnection();
      if (this.destroyed) return;
    } catch (error) {
      logger.warn(`Bridge connection check failed during initialization: ${error}`, 'ConnectionManager');
    }

    if (this.destroyed) return;
    // Setup plugin connector
    this.setupPluginConnector();

    // S-327: no timer of our own. AudioEngineManager's health check is the app's ONE periodic engine ping
    // (10 s, over the shared engine link); each tick's answer drives the bridge status. (This used to be
    // a second, 5 s timer opening its own ping socket — the S256 #7 connect/disconnect churn.)
    this.stopHealthTicks?.();
    this.stopHealthTicks = getAudioEngineManager().onHealthTick(({ alive }): void => {
      if (this.destroyed) return;
      this.lastBridgePingTime = Date.now();
      this.applyBridgeLiveness(alive);
    });
    
  }


  async startPluginConnector(): Promise<void> {
    try {
      await pluginConnector.start();
    } catch (error) {
      logger.error('Failed to start plugin connector', error as Error, 'ConnectionManager');
      throw error;
    }
  }

  async stopPluginConnector(): Promise<void> {
    try {
      await pluginConnector.stop();
    } catch (error) {
      logger.error('Failed to stop plugin connector', error as Error, 'ConnectionManager');
    }
  }

  async restartPluginConnector(): Promise<void> {
    try {
      await pluginConnector.restart();
    } catch (error) {
      logger.error('Failed to restart plugin connector', error as Error, 'ConnectionManager');
      throw error;
    }
  }

  async getStatus(): Promise<ConnectionStatus> {
    const status: ConnectionStatus = {
      ...this.status,
      pluginConnector: pluginConnector.getStatus()
    };

    return status;
  }

  /** The engine link is the one connection left: any service (the palette still names 'mcp') re-checks it. */
  async reconnect(_service: 'mcp' | 'bridge'): Promise<void> {
    await this.checkBridgeConnection(true);
  }

  async syncProject(): Promise<{ success: boolean; message: string }> {
    // LEGACY ENGINE: Manual sync is disabled
    // With 1:1 mapping, the SAS project IS the legacy project.
    // No need to "sync" - just save/load explicitly.
    console.log('[ConnectionManager] syncProject DISABLED for the audio engine');
    return { success: true, message: 'Sync not needed for the audio engine' };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true; // revoke pending async continuations before any cleanup
    for (const off of this.unsubscribe.splice(0)) off();
    this.stopHealthTicks?.();
    this.stopHealthTicks = undefined;
    this.removeAllListeners();
  }


}
