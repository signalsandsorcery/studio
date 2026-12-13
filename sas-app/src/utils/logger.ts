/**
 * Application logger utility
 * Provides structured logging with different levels
 */

export enum LogLevel {
  ERROR = 'error',
  WARN = 'warn',
  INFO = 'info',
  DEBUG = 'debug'
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  context?: string;
  error?: Error;
  data?: Record<string, any>;
  timestamp: Date;
}

class Logger {
  private isDevelopment = process.env.NODE_ENV === 'development';
  private isTest = process.env.NODE_ENV === 'test';
  
  private log(level: LogLevel, message: string, context?: string, data?: any) {
    // Don't log in test environment unless it's an error
    if (this.isTest && level !== LogLevel.ERROR) {
      return;
    }

    // In production, we might send to a logging service
    // For now, we'll use console methods appropriately
    if (this.isDevelopment || level === LogLevel.ERROR) {
      const logMessage = context ? `[${context}] ${message}` : message;
      
      switch (level) {
        case LogLevel.ERROR:
          if (data instanceof Error) {
            console.error(logMessage, data);
          } else {
            console.error(logMessage, data || '');
          }
          break;
        case LogLevel.WARN:
          if (this.isDevelopment) {
            console.warn(logMessage, data || '');
          }
          break;
        case LogLevel.INFO:
          if (this.isDevelopment) {
            console.info(logMessage, data || '');
          }
          break;
        case LogLevel.DEBUG:
          if (this.isDevelopment && process.env.DEBUG) {
            console.debug(logMessage, data || '');
          }
          break;
      }
    }
  }

  error(message: string, error?: Error | any, context?: string) {
    this.log(LogLevel.ERROR, message, context, error);
  }

  warn(message: string, context?: string, data?: any) {
    this.log(LogLevel.WARN, message, context, data);
  }

  info(message: string, context?: string, data?: any) {
    this.log(LogLevel.INFO, message, context, data);
  }

  debug(message: string, context?: string, data?: any) {
    this.log(LogLevel.DEBUG, message, context, data);
  }
}

export const logger = new Logger();