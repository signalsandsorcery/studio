import './styles/index.css';
import { initBrowserClerk } from './services/browserClerkLoader';

// The shim and plug-in stores hydrate at module evaluation. Resolve the
// browser identity first, before even importing those modules.
async function startBrowserStudio() {
  await initBrowserClerk(true);
  await import('./main');
}
void startBrowserStudio();
