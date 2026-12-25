import { handlePluginDisabled, handlePluginEnabled } from '../../handlers/misc-handlers';
import type { OrchestratorHandlerContext } from '../../types';

/** Someone else switched a panel: the notice calls it by the name people see. */

const told = (type: 'plugin:enabled' | 'plugin:disabled', name?: string, provenance: 'agent' | 'user' = 'agent'): unknown => {
  const toast = jest.fn();
  const event = { timestamp: 0, provenance, payload: { pluginId: '@signalsandsorcery/stems', name } };
  const ctx = { toast } as unknown as OrchestratorHandlerContext;
  if (type === 'plugin:enabled') handlePluginEnabled({ ...event, type }, ctx);
  else handlePluginDisabled({ ...event, type }, ctx);
  return toast.mock.calls[0]?.[0]?.message;
};

describe('a panel switched by someone else', () => {
  it.each(['plugin:enabled', 'plugin:disabled'] as const)('%s names the panel', (type) => {
    expect(told(type, 'Stems')).toBe('Stems');
    expect(told(type)).toBe('@signalsandsorcery/stems');
    expect(told(type, 'Stems', 'user')).toBeUndefined();
  });
});
