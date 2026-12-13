#!/usr/bin/env node
/**
 * Automated test runner for gateway proxy integration tests
 *
 * This script:
 * 1. Initializes Electron to get access to safeStorage
 * 2. Decrypts the Clerk auth token from secure storage
 * 3. Runs the integration tests with the decrypted token
 */

const { app, safeStorage } = require('electron');
const Store = require('electron-store');
const { execSync } = require('child_process');
const path = require('path');
const os = require('os');

const TOKEN_KEY = 'clerk_id_token';

// Set the app data directory to match the actual Signals & Sorcery app
const appDataPath = path.join(os.homedir(), 'Library', 'Application Support', 'signals-and-sorcery');
app.setPath('userData', appDataPath);

async function getDecryptedToken() {
  const store = new Store({
    cwd: appDataPath
  });

  const storedValue = store.get(TOKEN_KEY);
  if (!storedValue) {
    throw new Error('No Clerk auth token found. Please log in to the app first.');
  }

  const isEncrypted = store.get(`${TOKEN_KEY}_encrypted`, true);

  if (isEncrypted && safeStorage.isEncryptionAvailable()) {
    const buffer = Buffer.from(storedValue, 'base64');
    return safeStorage.decryptString(buffer);
  } else {
    return Buffer.from(storedValue, 'base64').toString('utf-8');
  }
}

async function runTests() {
  try {
    console.log('=== Gateway Proxy Integration Test Runner ===\n');
    console.log('Waiting for Electron to initialize...');

    await app.whenReady();

    console.log('✅ Electron ready');
    console.log('Decrypting Clerk auth token...');

    const token = await getDecryptedToken();

    console.log('✅ Token decrypted successfully');
    console.log('   Token prefix:', token.substring(0, 30) + '...');
    console.log('\n🚀 Running integration tests...\n');

    // Run the tests with the token
    execSync(
      'npx jest src/__tests__/integration/gateway-proxy-routing.integration.test.ts --verbose --runInBand',
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          TEST_CLERK_AUTH_TOKEN: token,
          NODE_ENV: 'test'
        }
      }
    );

    console.log('\n✅ Tests completed!\n');
    app.quit();
    process.exit(0);

  } catch (error) {
    console.error('\n❌ Error:', error.message);
    console.error('\nMake sure you are logged in to the Signals & Sorcery app.\n');
    app.quit();
    process.exit(1);
  }
}

app.on('ready', runTests);

// Prevent app from quitting before tests complete
app.on('window-all-closed', (e) => {
  // Don't quit - we're running headless
});
