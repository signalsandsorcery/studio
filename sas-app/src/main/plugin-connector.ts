/**
 * Plugin Connector Service
 *
 * This service simulates VST3 plugin connections to the broker
 * since actual VST3 plugins cannot connect due to sandbox restrictions.
 * Its worker watches the project for Surge instances and connects them to the broker.
 */

import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { logger } from '../utils/logger';
import { TypedEventEmitter } from '../types/typed-event-emitter';
import type { PluginConnectorEvents } from '../types/event-types';

export interface PluginConnectorStatus {
  running: boolean;
  connected: boolean;
  plugins: number;
  tracks: string[];
  lastError?: string;
  pid?: number;
}

export class PluginConnector extends TypedEventEmitter<PluginConnectorEvents> {
  private process?: ChildProcess;
  private status: PluginConnectorStatus = {
    running: false,
    connected: false,
    plugins: 0,
    tracks: []
  };
  private restartAttempts = 0;
  private maxRestartAttempts = 3;
  private isShuttingDown = false;

  constructor() {
    super();
    
    // Handle process termination
    process.on('SIGINT', () => this.stop());
    process.on('SIGTERM', () => this.stop());
  }

  async start(): Promise<void> {
    if (this.process) {
      logger.info('Plugin connector already running', 'PluginConnector');
      return;
    }

    try {
      logger.info('Starting plugin connector...', 'PluginConnector');
      
      // Path to the connector script (v2 with PIID support)
      // When bundled, everything is in dist/main/index.js so __dirname is dist/main
      // The worker file is at dist/main/plugin-connector-worker.js
      const scriptPath = path.join(__dirname, 'plugin-connector-worker.js');
      
      logger.info(`Plugin connector script path: ${scriptPath}`, 'PluginConnector');
      
      // Verify the file exists
      if (!require('fs').existsSync(scriptPath)) {
        throw new Error(`Plugin connector worker script not found at ${scriptPath}`);
      }
      
      // Start the connector process. process.execPath (the Electron binary,
      // demoted to plain Node by ELECTRON_RUN_AS_NODE) — NOT a bare 'node',
      // which packaged end-user machines don't have on PATH.
      this.process = spawn(process.execPath, [scriptPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1'
        }
      });

      if (!this.process.pid) {
        throw new Error('Failed to start plugin connector process');
      }

      this.status.pid = this.process.pid;
      this.status.running = true;
      
      // Handle stdout
      if (this.process.stdout) {
        this.process.stdout.on('data', (data) => {
          const text = data.toString();
          
          // Parse status updates from the worker (format: STATUS:{...})
          if (text.includes('STATUS:')) {
            try {
              const lines = text.split('\n');
              for (const line of lines) {
                if (line.startsWith('STATUS:')) {
                  const jsonStr = line.substring('STATUS:'.length);
                  const statusData = JSON.parse(jsonStr);
                  logger.debug(`Plugin connector status update: ${JSON.stringify(statusData)}`, 'PluginConnector');
                  this.updateStatus(statusData);
                }
              }
            } catch (e) {
              logger.debug(`Failed to parse plugin connector status: ${e}`, 'PluginConnector');
            }
          }
          
          // Log other output (but not STATUS lines which we already handled)
          const nonStatusLines = text.split('\n').filter((line: string) => !line.startsWith('STATUS:')).join('\n').trim();
          if (nonStatusLines) {
            logger.debug(nonStatusLines, 'PluginConnector');
          }
        });
      }

      // Handle stderr (debug output, not necessarily errors)
      if (this.process.stderr) {
        this.process.stderr.on('data', (data) => {
          const text = data.toString().trim();
          if (text) {
            // Only treat as error if it contains actual error indicators
            if (text.includes('Error:') || text.includes('Failed') || text.includes('FATAL')) {
              logger.error('Plugin connector error output', new Error(text), 'PluginConnector');
            } else {
              // Log as debug - this is normal diagnostic output
              logger.debug(`Plugin connector stderr: ${text}`, 'PluginConnector');
            }
          }
        });
      }

      // Handle process exit
      this.process.on('exit', (code) => {
        logger.info(`Plugin connector exited with code ${code}`, 'PluginConnector');
        this.process = undefined;
        this.status.running = false;
        this.status.connected = false;
        this.status.pid = undefined;
        this.emit('status-change', this.status);

        // Auto-restart if not shutting down
        if (!this.isShuttingDown && code !== 0 && this.restartAttempts < this.maxRestartAttempts) {
          this.restartAttempts++;
          logger.info(`Restarting plugin connector (attempt ${this.restartAttempts})...`, 'PluginConnector');
          setTimeout(() => {
            this.start().catch(err => {
              logger.error('Failed to restart plugin connector', err, 'PluginConnector');
            });
          }, 2000);
        }
      });
      
      // Reset restart counter on successful start
      this.restartAttempts = 0;
      
      this.emit('started');
      this.emit('status-change', this.status);
      
      logger.info(`Plugin connector started with PID ${this.process.pid}`, 'PluginConnector');
      
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      logger.error('Failed to start plugin connector', err, 'PluginConnector');
      this.status.running = false;
      this.status.lastError = err.message;
      this.emit('error', err);
      this.emit('status-change', this.status);
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (!this.process) {
      return;
    }

    this.isShuttingDown = true;
    
    logger.info('Stopping plugin connector...', 'PluginConnector');
    
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (this.process) {
          logger.warn('Force killing plugin connector', 'PluginConnector');
          this.process.kill('SIGKILL');
        }
        resolve();
      }, 5000);

      if (this.process) {
        this.process.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
        
        this.process.kill('SIGTERM');
      } else {
        clearTimeout(timeout);
        resolve();
      }
    });
  }

  async restart(): Promise<void> {
    logger.info('Restarting plugin connector...', 'PluginConnector');
    await this.stop();
    this.isShuttingDown = false;
    this.restartAttempts = 0;
    await this.start();
  }


  private updateStatus(data: Partial<PluginConnectorStatus>): void {
    const oldPlugins = this.status.plugins;
    
    this.status = {
      ...this.status,
      ...data
    };
    
    // Emit specific events
    if (data.plugins !== undefined && data.plugins !== oldPlugins) {
      this.emit('plugins-change', data.plugins);
    }
    
    this.emit('status-change', this.status);
  }

  getStatus(): PluginConnectorStatus {
    return { ...this.status };
  }

  isRunning(): boolean {
    return this.status.running && !!this.process;
  }
}

// Export singleton instance
export const pluginConnector = new PluginConnector();