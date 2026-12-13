/**
 * Duplicate Prevention Tracker
 * 
 * Prevents duplicate tool execution by tracking recent operations
 * and detecting when the same operation is attempted twice.
 */

export interface TrackedOperation {
  tool: string;
  params: any;
  timestamp: number;
  hash: string;
}

export class DuplicatePreventionTracker {
  private recentOperations: Map<string, TrackedOperation> = new Map();
  private readonly DEDUP_WINDOW_MS = 5000; // 5 second window
  private readonly MAX_TRACKED = 100;

  /**
   * Generate a hash for an operation to detect duplicates
   */
  private generateHash(tool: string, params: any): string {
    const normalized = JSON.stringify({ tool, params: this.normalizeParams(params) });
    // Simple hash for browser environment
    let hash = 0;
    for (let i = 0; i < normalized.length; i++) {
      const char = normalized.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return `${tool}-${hash}`;
  }

  /**
   * Normalize parameters for consistent comparison
   */
  private normalizeParams(params: any): any {
    if (!params) return {};
    
    // Sort object keys for consistent comparison
    if (typeof params === 'object' && !Array.isArray(params)) {
      const sorted: any = {};
      Object.keys(params).sort().forEach(key => {
        sorted[key] = params[key];
      });
      return sorted;
    }
    
    return params;
  }

  /**
   * Check if an operation is a duplicate of a recent operation
   */
  isDuplicate(tool: string, params: any): boolean {
    const hash = this.generateHash(tool, params);
    const existing = this.recentOperations.get(hash);
    
    if (!existing) {
      return false;
    }
    
    const now = Date.now();
    const age = now - existing.timestamp;
    
    // If operation is within dedup window, it's a duplicate
    if (age < this.DEDUP_WINDOW_MS) {
      console.warn(`[DuplicatePrevention] Duplicate detected: ${tool} (${age}ms since last call)`);
      return true;
    }
    
    // Old operation, remove it
    this.recentOperations.delete(hash);
    return false;
  }

  /**
   * Track a new operation
   */
  trackOperation(tool: string, params: any): void {
    const hash = this.generateHash(tool, params);
    const operation: TrackedOperation = {
      tool,
      params,
      timestamp: Date.now(),
      hash
    };
    
    this.recentOperations.set(hash, operation);
    
    // Cleanup old operations
    this.cleanup();
  }

  /**
   * Clean up old operations to prevent memory leak
   */
  private cleanup(): void {
    const now = Date.now();
    const toDelete: string[] = [];
    
    // Remove operations older than dedup window
    for (const [hash, op] of this.recentOperations) {
      if (now - op.timestamp > this.DEDUP_WINDOW_MS) {
        toDelete.push(hash);
      }
    }
    
    toDelete.forEach(hash => this.recentOperations.delete(hash));
    
    // If still too many, remove oldest
    if (this.recentOperations.size > this.MAX_TRACKED) {
      const sorted = Array.from(this.recentOperations.entries())
        .sort((a, b) => a[1].timestamp - b[1].timestamp);
      
      const toRemove = sorted.slice(0, sorted.length - this.MAX_TRACKED);
      toRemove.forEach(([hash]) => this.recentOperations.delete(hash));
    }
  }

  /**
   * Clear all tracked operations
   */
  clear(): void {
    this.recentOperations.clear();
  }

  /**
   * Get statistics about tracked operations
   */
  getStats(): {
    tracked: number;
    recentDuplicates: number;
    oldestTimestamp: number | null;
  } {
    const now = Date.now();
    let recentDuplicates = 0;
    let oldestTimestamp: number | null = null;
    
    for (const op of this.recentOperations.values()) {
      if (now - op.timestamp < 1000) {
        // Count operations in last second as potential duplicates
        recentDuplicates++;
      }
      
      if (!oldestTimestamp || op.timestamp < oldestTimestamp) {
        oldestTimestamp = op.timestamp;
      }
    }
    
    return {
      tracked: this.recentOperations.size,
      recentDuplicates: Math.max(0, recentDuplicates - 1), // Subtract 1 for the original
      oldestTimestamp
    };
  }
}

// Singleton instance
export const duplicateTracker = new DuplicatePreventionTracker();