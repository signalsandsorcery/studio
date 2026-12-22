import './styles/index.css';
import { initBrowserClerk } from './services/browserClerkLoader';
import { grimoireLoadError, initGrimoire } from './services/browserGrimoireControl';
import { initSamplerCatalog } from './services/browserGrimoireSampler';

/** A notice the musician can see even before the app's toast host mounts. */
function showEngineLoadNotice(reason: string) {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'alert');
  notice.dataset.testid = 'engine-load-error';
  notice.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;'
    + 'max-width:560px;padding:10px 14px;border-radius:6px;background:#3b1d1d;color:#fff;font:13px system-ui,sans-serif;'
    + 'box-shadow:0 2px 12px rgba(0,0,0,.4);cursor:pointer';
  notice.textContent = `Audio engine unavailable: ${reason}. Play will try again; reload the page if it keeps failing. (Click to dismiss.)`;
  notice.addEventListener('click', () => notice.remove());
  document.body.appendChild(notice);
}

// The shim and plug-in stores hydrate at module evaluation. Resolve the
// browser identity first, before even importing those modules.
async function startBrowserStudio() {
  await Promise.all([initBrowserClerk(true), import.meta.env.VITE_STUDIO_SAMPLER === '1' && Promise.all([
    initGrimoire().catch(() => console.warn('Grimoire WASM unavailable:', grimoireLoadError())),
    initSamplerCatalog(),
  ])]);
  await import('./main');
  const loadError = grimoireLoadError();
  if (loadError) showEngineLoadNotice(loadError);
}
void startBrowserStudio();
