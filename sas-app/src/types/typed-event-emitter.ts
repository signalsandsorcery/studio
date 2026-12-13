/**
 * Type-safe EventEmitter wrapper
 *
 * Usage:
 * ```typescript
 * interface MyEvents {
 *   'data': (value: string, count: number) => void;
 *   'error': (error: Error) => void;
 * }
 *
 * class MyClass extends TypedEventEmitter<MyEvents> {
 *   doSomething() {
 *     this.emit('data', 'hello', 42); // Type-safe!
 *     // this.emit('data', 'hello'); // Error: missing argument
 *     // this.emit('invalid'); // Error: unknown event
 *   }
 * }
 * ```
 */

import { EventEmitter } from 'events';

/**
 * Event map where keys are event names and values are listener function signatures
 */
export interface EventMap {
  [event: string]: (...args: any[]) => void;
}

/**
 * Extract parameter types from an event listener function
 */
type EventParams<T extends (...args: any[]) => void> = Parameters<T>;

/**
 * Type-safe EventEmitter that enforces event names and parameter types
 */
export class TypedEventEmitter<TEvents extends EventMap> extends EventEmitter {
  /**
   * Emit an event with type-safe parameters
   */
  emit<K extends keyof TEvents & string>(
    eventName: K,
    ...args: EventParams<TEvents[K]>
  ): boolean {
    return super.emit(eventName, ...args);
  }

  /**
   * Add a listener with type-safe parameters
   */
  on<K extends keyof TEvents & string>(
    eventName: K,
    listener: TEvents[K]
  ): this {
    return super.on(eventName, listener);
  }

  /**
   * Add a one-time listener with type-safe parameters
   */
  once<K extends keyof TEvents & string>(
    eventName: K,
    listener: TEvents[K]
  ): this {
    return super.once(eventName, listener);
  }

  /**
   * Remove a listener with type-safe parameters
   */
  off<K extends keyof TEvents & string>(
    eventName: K,
    listener: TEvents[K]
  ): this {
    return super.off(eventName, listener);
  }

  /**
   * Remove all listeners for an event or all events
   */
  removeAllListeners<K extends keyof TEvents & string>(eventName?: K): this {
    return super.removeAllListeners(eventName);
  }

  /**
   * Get listeners for an event with proper typing
   */
  listeners<K extends keyof TEvents & string>(eventName: K): TEvents[K][] {
    return super.listeners(eventName) as TEvents[K][];
  }

  /**
   * Get raw listeners for an event with proper typing
   */
  rawListeners<K extends keyof TEvents & string>(eventName: K): TEvents[K][] {
    return super.rawListeners(eventName) as TEvents[K][];
  }
}
