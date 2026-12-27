import './styles/index.css';
import { areVisitorSongsKept, initBrowserClerk } from './services/browserClerkLoader';
import { grimoireLoadError, initGrimoire } from './services/browserGrimoireControl';
import { initSamplerCatalog } from './services/browserGrimoireSampler';
import { initSurgeCatalog } from './services/browserSurgePresets';

/** A notice the musician can see even before the app's toast host mounts. */
function showNotice(testId: string, text: string) {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'alert');
  notice.dataset.testid = testId;
  notice.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;'
    + 'max-width:560px;padding:10px 14px;border-radius:6px;background:#3b1d1d;color:#fff;font:13px system-ui,sans-serif;'
    + 'box-shadow:0 2px 12px rgba(0,0,0,.4);cursor:pointer';
  notice.textContent = `${text} (Click to dismiss.)`;
  notice.addEventListener('click', () => notice.remove());
  document.body.appendChild(notice);
}
function showEngineLoadNotice(reason: string) {
  showNotice('engine-load-error', `Audio engine unavailable: ${reason}. Play will try again; reload the page if it keeps failing.`);
}

// Names and other fields are stored when they are left. A page that goes away does not leave them by itself.
window.addEventListener('pagehide', () => {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
});

const SIGN_IN_PATIENCE_MS = 4000;

/** The whole page says why Studio is not there, with a way to try again. */
function pageNotice(testId: string, role: 'status' | 'alert', text: string): HTMLElement {
  const notice = document.createElement('div');
  notice.setAttribute('role', role);
  notice.dataset.testid = testId;
  notice.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;'
    + 'gap:16px;padding:24px;text-align:center;background:#050608;color:#f7fffb;font:15px system-ui,sans-serif';
  const words = document.createElement('p');
  words.style.maxWidth = '560px';
  words.textContent = text;
  const reload = document.createElement('button');
  reload.textContent = 'Reload';
  reload.style.cssText = 'padding:8px 20px;border-radius:6px;border:1px solid #6af2c5;background:transparent;color:#6af2c5;font:inherit;cursor:pointer';
  reload.addEventListener('click', () => window.location.reload());
  notice.append(words, reload);
  return notice;
}

/**
 * Studio opens only when it knows whose projects to show, so a sign-in service that does not answer would leave the page
 * blank. Says so after a while. Returns the function that takes the notice away.
 */
function tellWhenSignInIsSlow(): () => void {
  const notice = pageNotice('sign-in-slow', 'status',
    'Studio is waiting for the sign-in service, which is slow to answer. It opens by itself as soon as it can.');
  const timer = window.setTimeout(() => document.body.appendChild(notice), SIGN_IN_PATIENCE_MS);
  return () => { window.clearTimeout(timer); notice.remove(); };
}

/** Whether the browser lets this page keep anything. When its site data is blocked, only asking for the storage throws. */
function canKeepWork(): boolean {
  try {
    return Boolean(window.localStorage);
  } catch {
    return false;
  }
}

// The shim and plug-in stores hydrate at module evaluation. Resolve the
// browser identity first, before even importing those modules.
async function startBrowserStudio() {
  if (!canKeepWork()) {
    document.body.appendChild(pageNotice('storage-blocked', 'alert',
      'Studio keeps your songs in this browser, and the browser does not let this page keep anything. '
      + 'Allow cookies and site data for this page in the browser\'s settings, then reload.'));
    return;
  }
  const signInAnswered = tellWhenSignInIsSlow();
  await Promise.all([initBrowserClerk(true).finally(signInAnswered), import.meta.env.VITE_STUDIO_SAMPLER !== '0' && Promise.all([
    initGrimoire().catch(() => console.warn('Grimoire WASM unavailable:', grimoireLoadError())),
    initSamplerCatalog(),
    initSurgeCatalog().catch(() => false),
    import('./services/browserWasmInstruments').then((m) => m.initWasmInstrumentCatalogs()).catch(() => []),
  ])]);
  try {
    await import('./main');
  } catch (error) {
    console.error('Studio could not start:', error);
    document.body.appendChild(pageNotice('studio-not-started', 'alert',
      'Studio could not start. Check your internet connection, then reload. Your songs are still in this browser.'));
    return;
  }
  const loadError = grimoireLoadError();
  if (loadError) showEngineLoadNotice(loadError);
  if (areVisitorSongsKept()) {
    showNotice('visitor-songs-kept', 'The songs from before you signed in could not be moved into your account. They are safe in this browser: sign out to see them.');
  }
}
void startBrowserStudio();
