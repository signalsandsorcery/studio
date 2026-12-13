/**
 * The renderer's command registry (S-390): the command definitions the bus can perform, and the named handler
 * targets components lend them (`useCommandTarget`). A target is the component's OWN handler bag — a command never
 * re-implements what a click does.
 */
import { useEffect, useRef } from 'react';
import type { CommandDefinition, CommandTargetMap, CommandTargetName, TargetLookup } from './types';

export class CommandRegistry {
  private readonly defs = new Map<string, CommandDefinition>();

  register(def: CommandDefinition): void {
    if (!/^ui\.[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(def.descriptor.id)) {
      throw new Error(`[CommandRegistry] invalid command id "${def.descriptor.id}" (expected ui.<noun>.<verb>)`);
    }
    this.defs.set(def.descriptor.id, def);
  }

  registerAll(defs: readonly CommandDefinition[]): void {
    for (const def of defs) this.register(def);
  }

  get(id: string): CommandDefinition | undefined {
    return this.defs.get(id);
  }

  has(id: string): boolean {
    return this.defs.has(id);
  }

  list(): CommandDefinition[] {
    return [...this.defs.values()];
  }
}

type AnyTarget = CommandTargetMap[CommandTargetName];

export class TargetRegistry implements TargetLookup {
  private readonly targets = new Map<CommandTargetName, AnyTarget>();
  private readonly listeners = new Set<() => void>();

  /** Lend a target; returns the release (only releases if it is still the registered one). */
  set<K extends CommandTargetName>(name: K, target: CommandTargetMap[K]): () => void {
    this.targets.set(name, target);
    this.notify();
    return (): void => {
      if (this.targets.get(name) === target) {
        this.targets.delete(name);
        this.notify();
      }
    };
  }

  get<K extends CommandTargetName>(name: K): CommandTargetMap[K] | null {
    const target = this.targets.get(name);
    return target === undefined ? null : (target as CommandTargetMap[K]);
  }

  has(name: CommandTargetName): boolean {
    return this.targets.has(name);
  }

  /** Called whenever a target is lent or released (navigation waits for one to arrive). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (err: unknown) {
        console.warn('[TargetRegistry] listener failed:', err);
      }
    }
  }
}

let sharedTargets: TargetRegistry | null = null;
/** The renderer's one target registry. */
export function commandTargets(): TargetRegistry {
  if (!sharedTargets) sharedTargets = new TargetRegistry();
  return sharedTargets;
}

/** Tests: a fresh shared target registry. */
export function resetCommandTargetsForTests(): TargetRegistry {
  sharedTargets = new TargetRegistry();
  return sharedTargets;
}

/**
 * Lend a component's own handlers to the command layer while it is mounted. The latest render's handlers are used
 * (read through a ref), so the target is lent once, not on every render.
 */
export function useCommandTarget<K extends CommandTargetName>(
  name: K,
  target: CommandTargetMap[K] | null,
  registry: TargetRegistry = commandTargets()
): void {
  const ref = useRef<CommandTargetMap[K] | null>(target);
  ref.current = target;
  const enabled = target !== null;
  useEffect(() => {
    if (!enabled) return undefined;
    const proxy = new Proxy({} as CommandTargetMap[K], {
      get(_obj: CommandTargetMap[K], prop: string | symbol): unknown {
        const current = ref.current as unknown as Record<string | symbol, unknown> | null;
        const value = current ? current[prop] : undefined;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(current) : value;
      },
    });
    return registry.set(name, proxy);
  }, [name, enabled, registry]);
}
