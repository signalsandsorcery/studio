/**
 * IPC-level duplicate prevention for MCP execute calls
 * Prevents the same tool from being called multiple times in quick succession
 */

// These reads depend on the active document, which is absent from their IPC
// parameters. Even an in-flight response may belong to a different opening.
function isDocumentRead(method: string): boolean {
  return method === 'recording_sessions' || method === 'recording_tracks'
    || method === 'sas_history_list' || method === 'sas_inspect_history' || method === 'midi_read_notes';
}

interface PendingRequest {
  method: string;
  params: string; // JSON stringified for comparison
  timestamp: number;
  promise: Promise<any>;
}

export class IPCDuplicatePrevention {
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private readonly DEDUP_WINDOW_MS = 5000; // 5 second window to handle UI delays
  
  /**
   * Generate a key for request deduplication
   * For track creation and scene creation, use only the name parameter to detect duplicates
   */
  private generateKey(method: string, params: any): string {
    // Special handling for track creation - only consider the name
    if (method === 'dsl_track_create' && params?.name) {
      return `${method}:name=${params.name}`;
    }

    // Special handling for scene creation - only consider the name/folderName
    // Prevents duplicate folders from concurrent scene_create calls
    if (method === 'scene_create' && params?.name) {
      return `${method}:name=${params.name}`;
    }

    // Special handling for folder creation
    if (method === 'dsl_folder_create' && params?.name) {
      return `${method}:name=${params.name}`;
    }

    // For other methods, use full params
    const normalizedParams = JSON.stringify(params || {});
    return `${method}:${normalizedParams}`;
  }
  
  /**
   * Check if this is a duplicate request and return existing promise if so
   */
  getDuplicatePromise(method: string, params: any): Promise<any> | null {
    if (isDocumentRead(method)) return null;
    // Skip duplicate prevention for non-deterministic operations
    const nonDeterministicOps = [
      'rack_apply_random_fx',  // Shuffle FX should always execute
      'dsl_shuffle_preset',    // Shuffle preset should always execute
      'dsl_generate_drums',    // Generation operations should always execute
      // #585 (the composer's "Other tracks" section): a state read it re-issues after every change (a replayed answer
      // shows stale M/S), and the absolute mix setters it sends (idempotent, so running a repeat is harmless, while
      // replaying one swallows a quick M on, off, on). Deletes stay deduplicated.
      'track_list_unowned',
      'dsl_track_mute',
      'dsl_track_solo',
      'dsl_track_volume',
    ];

    if (nonDeterministicOps.includes(method)) {
      return null; // Always execute, never cache
    }

    const key = this.generateKey(method, params);
    const existing = this.pendingRequests.get(key);

    if (!existing) {
      return null;
    }

    const age = Date.now() - existing.timestamp;

    // If request is within dedup window, return the existing promise
    if (age < this.DEDUP_WINDOW_MS) {
      console.warn(`[IPCDuplicatePrevention] Duplicate request detected: ${method} (${age}ms since last call)`);
      return existing.promise;
    }

    // Old request, remove it
    this.pendingRequests.delete(key);
    return null;
  }
  
  /**
   * Track a new request
   */
  trackRequest(method: string, params: any, promise: Promise<any>): void {
    if (isDocumentRead(method)) return;
    const key = this.generateKey(method, params);
    
    const entry = {
      method,
      params: JSON.stringify(params || {}),
      timestamp: Date.now(),
      promise
    };
    this.pendingRequests.set(key, entry);

    // A newer invocation may reuse the key before this timer fires.
    const scheduleCleanup = (): void => {
      setTimeout(() => {
        if (this.pendingRequests.get(key) === entry) this.pendingRequests.delete(key);
      }, this.DEDUP_WINDOW_MS);
    };
    void promise.then(scheduleCleanup, scheduleCleanup);

    // Also clean up old requests periodically
    this.cleanup();
  }
  
  /**
   * Clean up old pending requests
   */
  private cleanup(): void {
    const now = Date.now();
    const toDelete: string[] = [];
    
    for (const [key, request] of this.pendingRequests) {
      if (now - request.timestamp > this.DEDUP_WINDOW_MS * 2) {
        toDelete.push(key);
      }
    }
    
    toDelete.forEach(key => this.pendingRequests.delete(key));
  }
  
  /**
   * Get statistics
   */
  getStats(): { pending: number; oldestTimestamp: number | null } {
    let oldestTimestamp: number | null = null;
    
    for (const request of this.pendingRequests.values()) {
      if (!oldestTimestamp || request.timestamp < oldestTimestamp) {
        oldestTimestamp = request.timestamp;
      }
    }
    
    return {
      pending: this.pendingRequests.size,
      oldestTimestamp
    };
  }
}

// Singleton instance
export const ipcDuplicatePrevention = new IPCDuplicatePrevention();