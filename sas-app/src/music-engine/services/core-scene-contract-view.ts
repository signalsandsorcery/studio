import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/** Authoritative core values (including null) bypass only the legacy prompt fallback. */
export function coreContractViewFields(value: { coreContract?: CoreSceneContractView }): { contractPrompt?: string | null; coreContract?: CoreSceneContractView } {
  const view = value.coreContract;
  if (view?.authority !== 'core') return {};
  return { contractPrompt: view.status === 'ready' ? view.prompt : null, coreContract: view };
}
