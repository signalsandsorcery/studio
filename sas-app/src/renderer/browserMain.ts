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

const SIGN_IN_PATIENCE_MS = 4000;

/**
 * Studio opens only when it knows whose projects to show, so a sign-in service that does not answer would leave the page
 * blank. Says so after a while, with a way to try again. Returns the function that takes the notice away.
 */
function tellWhenSignInIsSlow(): () => void {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.dataset.testid = 'sign-in-slow';
  notice.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;'
    + 'gap:16px;padding:24px;text-align:center;background:#050608;color:#f7fffb;font:15px system-ui,sans-serif';
  const words = document.createElement('p');
  words.textContent = 'Studio is waiting for the sign-in service, which is slow to answer. It opens by itself as soon as it can.';
  const reload = document.createElement('button');
  reload.textContent = 'Reload';
  reload.style.cssText = 'padding:8px 20px;border-radius:6px;border:1px solid #6af2c5;background:transparent;color:#6af2c5;font:inherit;cursor:pointer';
  reload.addEventListener('click', () => window.location.reload());
  notice.append(words, reload);
  const timer = window.setTimeout(() => document.body.appendChild(notice), SIGN_IN_PATIENCE_MS);
  return () => { window.clearTimeout(timer); notice.remove(); };
}

// The shim and plug-in stores hydrate at module evaluation. Resolve the
// browser identity first, before even importing those modules.
async function startBrowserStudio() {
  const signInAnswered = tellWhenSignInIsSlow();
  await Promise.all([initBrowserClerk(true).finally(signInAnswered), import.meta.env.VITE_STUDIO_SAMPLER === '1' && Promise.all([
    initGrimoire().catch(() => console.warn('Grimoire WASM unavailable:', grimoireLoadError())),
    initSamplerCatalog(),
  ])]);
  await import('./main');
  const loadError = grimoireLoadError();
  if (loadError) showEngineLoadNotice(loadError);
}
void startBrowserStudio();
