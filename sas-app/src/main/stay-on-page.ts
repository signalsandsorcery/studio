/**
 * The main window shows Studio's own page and no other. A link without a target, a script or a panel that would lead it away
 * would leave the musician without Studio, and the page it lands on with all that Studio's page may do. A web address goes to
 * the browser instead; anything else goes nowhere.
 */
import type { WebContents } from 'electron';
import { isWebAddress } from '../shared/web-address';

/** The address without what only the page itself reads. */
const page = (address: string): string => address.replace(/[?#].*$/s, '');

export function stayOnPage(contents: Pick<WebContents, 'on' | 'setWindowOpenHandler' | 'getURL'>, openInBrowser: (address: string) => Promise<void>): void {
  const outside = (address: string): void => {
    if (isWebAddress(address)) void openInBrowser(address).catch((error: unknown) => console.warn('[Main] The browser did not open:', error));
    else console.warn('[Main] An address that is no web address was not opened');
  };
  contents.setWindowOpenHandler(({ url }) => {
    outside(url);
    return { action: 'deny' };
  });
  const leave = (event: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
    if (!event.isMainFrame || page(event.url) === page(contents.getURL())) return; // it may be loaded again
    event.preventDefault();
    outside(event.url);
  };
  contents.on('will-navigate', leave);
  contents.on('will-redirect', leave);
}
