import './styles/index.css';
import { initBrowserClerk } from './services/browserClerkLoader';
import { initGrimoire } from './services/browserGrimoireControl';
import { initSamplerCatalog } from './services/browserGrimoireSampler';

// The shim and plug-in stores hydrate at module evaluation. Resolve the
// browser identity first, before even importing those modules.
async function startBrowserStudio() {
  await Promise.all([initBrowserClerk(true), import.meta.env.VITE_STUDIO_SAMPLER === '1' && Promise.all([
    initGrimoire().catch(() => console.error('Grimoire WASM unavailable')),
    initSamplerCatalog(),
  ])]);
  await import('./main');
}
void startBrowserStudio();
