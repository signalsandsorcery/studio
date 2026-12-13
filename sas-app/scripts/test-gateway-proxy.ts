#!/usr/bin/env ts-node
/**
 * Helper script to run gateway proxy integration tests
 *
 * This script:
 * 1. Extracts the Clerk auth token from Electron's secure storage
 * 2. Sets it as an environment variable
 * 3. Runs the integration tests
 *
 * Usage:
 *   npm run test:gateway-proxy
 *   # OR
 *   ts-node scripts/test-gateway-proxy.ts
 */

import { execSync } from 'child_process';
import { app, safeStorage } from 'electron';
import Store from 'electron-store';

// Initialize electron app for store access
if (!app.isReady()) {
  console.log('Waiting for Electron app to be ready...');
  await app.whenReady();
}

const store = new Store();
const TOKEN_KEY = 'clerk_id_token';

function getClerkToken(): string | null {
  try {
    const storedValue = store.get(TOKEN_KEY) as string | undefined;

    if (!storedValue) {
      console.error('❌ No Clerk auth token found in store');
      console.error('   Please log in to the app first');
      return null;
    }

    const isEncrypted = store.get(`${TOKEN_KEY}_encrypted`, true) as boolean;

    let token: string;
    if (isEncrypted && safeStorage.isEncryptionAvailable()) {
      const buffer = Buffer.from(storedValue, 'base64');
      token = safeStorage.decryptString(buffer);
    } else {
      token = Buffer.from(storedValue, 'base64').toString('utf-8');
    }

    console.log('✅ Successfully retrieved Clerk auth token');
    console.log('   Token prefix:', token.substring(0, 20) + '...');
    return token;
  } catch (error) {
    console.error('❌ Error retrieving Clerk auth token:', error);
    return null;
  }
}

async function main(): Promise<void> {
  console.log('=== Gateway Proxy Integration Test Runner ===\n');

  // Get the Clerk token
  const token = getClerkToken();

  if (!token) {
    console.error('\n❌ Cannot run tests without Clerk auth token');
    console.error('   Please log in to the Signals & Sorcery app first\n');
    process.exit(1);
  }

  // Set as environment variable
  process.env.TEST_CLERK_AUTH_TOKEN = token;

  console.log('\n🚀 Running gateway proxy integration tests...\n');

  // Run the tests
  try {
    execSync(
      'npx jest src/__tests__/integration/gateway-proxy-routing.integration.test.ts --verbose',
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          TEST_CLERK_AUTH_TOKEN: token
        }
      }
    );

    console.log('\n✅ All tests completed successfully!\n');
  } catch (error) {
    console.error('\n❌ Tests failed\n');
    process.exit(1);
  }
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
