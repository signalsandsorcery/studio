import { IDENTITY } from '../app-identity';

/**
 * The app's display name (D-769, Steve: "go with \"Signals & Sorcery Studio\"").
 *
 * Phase 1 of the rename changes what people READ: window titles, the macOS app menu and About panel, dialogs, notices,
 * file-dialog filters, export generator strings, log banners. It deliberately does NOT change the app's identity:
 * package.json `name` ('signals-and-sorcery'), `build.productName` ('Signals & Sorcery'), `build.appId`, the .app
 * bundle name, artifact names, userData (`~/Library/Application Support/signals-and-sorcery`), the safeStorage keychain
 * service ("signals-and-sorcery Safe Storage") and every folder under ~/Music and ~/Library/Logs stay as they are.
 *
 * Never add a top-level `productName` to package.json and never call `app.setName()`: either changes `app.name`, which
 * moves userData and the keychain service, and users would lose their data and sign-in tokens
 * (guard: src/main/__tests__/app-identity-guard.test.ts).
 */
export const APP_DISPLAY_NAME = IDENTITY.displayName;
