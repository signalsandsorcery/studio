import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { getLogsPath } from '../shared/paths';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';

// Use global to ensure singleton works across module re-evaluations
const CRASH_LOGGER_GLOBAL_KEY = '__SAS_CRASH_LOGGER_INSTANCE__';

/** The local time as it stands in a log's file name: 2026-01-02_03-04-05. (By hand: the date library is 304 files, read at every start.) */
export function fileStamp(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}_${two(at.getHours())}-${two(at.getMinutes())}-${two(at.getSeconds())}`;
}

export class CrashLogger {
  private logPath: string = '';
  private logStream: fs.WriteStream | null = null;
  private latestStream: fs.WriteStream | null = null;
  private initialized: boolean = false;
  private initializationPending: boolean = false;

  static getInstance(): CrashLogger {
    // Use global to survive module re-evaluations
    if (!(global as any)[CRASH_LOGGER_GLOBAL_KEY]) {
      (global as any)[CRASH_LOGGER_GLOBAL_KEY] = new CrashLogger();
    }
    return (global as any)[CRASH_LOGGER_GLOBAL_KEY];
  }

  constructor() {
    // Delay initialization until app is ready
    if (app.isReady()) {
      this.initializeLogger();
    } else {
      app.on('ready', () => this.initializeLogger());
    }
  }

  private initializeLogger() {
    // Prevent multiple initializations
    if (this.initialized || this.initializationPending) {
      return;
    }
    this.initializationPending = true;

    // Create logs directory in user data - use consistent path for dev/prod
    const logsDir = getLogsPath();

    // Ensure logs directory exists
    if (!fs.existsSync(logsDir)) {
      // Linux: the logs folder is private state (0700); macOS and Windows keep the default.
      fs.mkdirSync(logsDir, { recursive: true, ...(process.platform === 'linux' ? { mode: 0o700 } : {}) });
    }

    // Create log file with timestamp
    const timestamp = fileStamp(new Date());
    this.logPath = path.join(logsDir, `session-${timestamp}.log`);

    // Also keep a latest.log that always has the most recent session
    const latestLogPath = path.join(logsDir, 'latest.log');

    // Create write streams
    this.logStream = fs.createWriteStream(this.logPath, { flags: 'a' });
    this.latestStream = fs.createWriteStream(latestLogPath, { flags: 'w' });

    // Write header
    const header = `
========================================
${APP_DISPLAY_NAME} Session Log
Started: ${new Date().toISOString()}
Platform: ${process.platform}
Electron: ${process.versions.electron}
Node: ${process.versions.node}
Chrome: ${process.versions.chrome}
========================================

`;

    this.logStream.write(header);
    this.latestStream.write(header);

    // Mark as initialized
    this.initialized = true;
    this.initializationPending = false;
  }
  
  log(level: 'info' | 'warn' | 'error' | 'fatal', message: string, details?: any) {
    // If not initialized yet, just console log
    if (!this.initialized || !this.logStream) {
      console.log(`[SessionLog] [${level}] ${message}`, details || '');
      return;
    }
    
    const timestamp = new Date().toISOString();
    const logEntry = {
      timestamp,
      level,
      message,
      details: details ? this.sanitizeDetails(details) : undefined
    };
    
    const logLine = `[${timestamp}] [${level.toUpperCase()}] ${message}\n`;
    
    // Write to both file streams
    if (this.logStream && !this.logStream.destroyed && this.logStream.writable) {
      try {
        this.logStream.write(logLine);
        if (this.latestStream && !this.latestStream.destroyed && this.latestStream.writable) {
          this.latestStream.write(logLine);
        }

        if (details) {
          const detailsLine = `Details: ${JSON.stringify(logEntry.details, null, 2)}\n`;
          this.logStream.write(detailsLine);
          if (this.latestStream && !this.latestStream.destroyed && this.latestStream.writable) {
            this.latestStream.write(detailsLine);
          }
        }

        this.logStream.write('\n');
        if (this.latestStream && !this.latestStream.destroyed && this.latestStream.writable) {
          this.latestStream.write('\n');
        }
        
        // Force flush for critical logs
        if (level === 'error' || level === 'fatal') {
          this.logStream.write('', () => {
            // Callback after write completes
          });
        }
      } catch (e) {
        console.error('Failed to write to log stream:', e);
      }
    }
    
    // Also log to console
    console.log(`[SessionLog] ${logLine.trim()}`);
    if (details) {
      console.log('Details:', details);
    }
  }
  
  private sanitizeDetails(details: any): any {
    // Remove sensitive information
    if (typeof details === 'object' && details !== null) {
      const sanitized = { ...details };
      
      // Remove auth tokens and passwords
      const sensitiveKeys = ['token', 'password', 'authToken', 'apiKey', 'secret'];
      
      const sanitizeObject = (obj: any): any => {
        if (Array.isArray(obj)) {
          return obj.map(sanitizeObject);
        }
        
        if (typeof obj === 'object' && obj !== null) {
          const result: any = {};
          
          for (const key in obj) {
            if (sensitiveKeys.some(sensitive => key.toLowerCase().includes(sensitive))) {
              result[key] = '[REDACTED]';
            } else {
              result[key] = sanitizeObject(obj[key]);
            }
          }
          
          return result;
        }
        
        return obj;
      };
      
      return sanitizeObject(sanitized);
    }
    
    return details;
  }
  
  logError(error: Error, context?: string) {
    const errorInfo = {
      name: error.name,
      message: error.message,
      stack: error.stack,
      context
    };
    
    this.log('error', `Error${context ? ` in ${context}` : ''}: ${error.message}`, errorInfo);
  }
  
  logCrash(reason: string, error?: Error) {
    // Attempt to capture last-known engine metrics for forensics
    let engineMetrics: Record<string, unknown> | undefined;
    let metricsTimeline: Array<{ metrics: unknown; timestamp: number }> | undefined;
    try {
      // Dynamic import to avoid circular deps - this is crash-time only
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getEngineHealthMonitor } = require('./services/engine-health-monitor') as {
        getEngineHealthMonitor: () => {
          getSnapshot: () => { metrics: unknown; stressLevel: string; xrunRate: number; cpuTrend: string };
          getSamplesTimeline: () => Array<{ metrics: unknown; timestamp: number }>;
        };
      };
      const monitor = getEngineHealthMonitor();
      const snapshot = monitor.getSnapshot();
      if (snapshot.metrics) {
        engineMetrics = {
          ...(snapshot.metrics as Record<string, unknown>),
          stressLevel: snapshot.stressLevel,
          xrunRate: snapshot.xrunRate,
          cpuTrend: snapshot.cpuTrend,
        };
      }
      // Capture full ~60s timeline for post-mortem trajectory analysis
      metricsTimeline = monitor.getSamplesTimeline();
    } catch {
      // Monitor may not be initialized - that's fine at crash time
    }

    const crashInfo = {
      reason,
      error: error ? {
        name: error.name,
        message: error.message,
        stack: error.stack
      } : undefined,
      processInfo: {
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
        cpuUsage: process.cpuUsage()
      },
      engineMetrics,
      metricsTimeline,
    };
    
    // Log with full details
    this.log('fatal', `CRASH: ${reason}${error ? ' - ' + error.message : ''}`, crashInfo);
    
    // Force sync write to ensure log is saved
    if (this.logStream && !this.logStream.destroyed && this.logStream.writable) {
      try {
        // Write crash details explicitly
        if (error) {
          this.logStream.write(`Error Details:\n`);
          this.logStream.write(`  Name: ${error.name}\n`);
          this.logStream.write(`  Message: ${error.message}\n`);
          this.logStream.write(`  Stack:\n${error.stack}\n`);
        }
        
        // Write a final marker
        this.logStream.write('\n=== CRASH LOG END ===\n');
        // End the stream
        this.logStream.end(() => {
          // Stream closed
        });
      } catch (e) {
        console.error('Failed to close log stream:', e);
      }
    }
  }
  
  getLogPath(): string {
    return this.logPath;
  }
  
  getLogsDirectory(): string {
    return path.dirname(this.logPath);
  }
}