// Simple EventEmitter for browser/renderer process.
// Extracted from loop-project-service.ts (god-file split W8) — a generic,
// domain-agnostic listener registry used as the LoopProjectService base class.
export class SimpleEventEmitter {
  private listeners: Map<string, Set<(...args: any[]) => any>> = new Map();

  on(event: string, listener: (...args: any[]) => any): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(listener);
  }

  once(event: string, listener: (...args: any[]) => any): void {
    const wrapper = (...args: any[]) => {
      this.off(event, wrapper);
      listener(...args);
    };
    this.on(event, wrapper);
  }

  off(event: string, listener: (...args: any[]) => any): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string, ...args: any[]): void {
    this.listeners.get(event)?.forEach(listener => {
      try {
        listener(...args);
      } catch (error) {
        console.error(`Error in event listener for ${event}:`, error);
      }
    });
  }

  removeAllListeners(event?: string): void {
    if (event) {
      this.listeners.delete(event);
    } else {
      this.listeners.clear();
    }
  }
}
