import type { GeneratorPlugin } from '../types/plugin-sdk.types';

const isPlugin = (value: unknown): value is GeneratorPlugin => typeof value === 'object' && value !== null && typeof (value as GeneratorPlugin).activate === 'function';
const isPluginClass = (value: unknown): value is new () => GeneratorPlugin => typeof value === 'function' && isPlugin((value as { prototype?: unknown }).prototype);

/** The plugin a module exports: as its default, as `plugin`, or else its first that is one. An instance, or a class made without arguments. */
export function pluginFromModule(module: Record<string, unknown>): GeneratorPlugin | null {
  const inner = module.default as { default?: unknown } | undefined;
  for (const value of [module.default, module.plugin, inner?.default, ...Object.values(module)]) {
    if (isPlugin(value)) return value;
    if (isPluginClass(value)) return new value();
  }
  return null;
}
