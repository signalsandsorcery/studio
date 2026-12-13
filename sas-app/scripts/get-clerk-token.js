#!/usr/bin/env node
/**
 * Helper script to extract Clerk auth token from Electron secure storage
 *
 * This runs in a Node.js context and can decrypt the token from the store.
 * Run this AFTER logging in to the app to get your token for testing.
 *
 * Usage:
 *   node scripts/get-clerk-token.js
 */

const Store = require('electron-store');
const path = require('path');
const os = require('os');

// Read the token from electron-store
// Note: We can't decrypt it here without safeStorage, so we'll just show the raw value
const store = new Store();

const TOKEN_KEY = 'clerk_id_token';
const storedValue = store.get(TOKEN_KEY);
const isEncrypted = store.get(`${TOKEN_KEY}_encrypted`, true);

console.log('=== Clerk Token Extractor ===\n');

if (!storedValue) {
  console.error('❌ No Clerk auth token found in store');
  console.error('   Please log in to the Signals & Sorcery app first\n');
  console.error('   Store location:', store.path);
  process.exit(1);
}

console.log('✅ Found Clerk auth token in store');
console.log('   Store location:', store.path);
console.log('   Is encrypted:', isEncrypted);

if (isEncrypted) {
  console.log('\n⚠️  Token is encrypted with Electron safeStorage');
  console.log('   Cannot decrypt in Node.js context');
  console.log('\n📝 To get your token for testing:');
  console.log('   1. Open the Signals & Sorcery app');
  console.log('   2. Open DevTools (View > Toggle Developer Tools)');
  console.log('   3. Go to Console tab');
  console.log('   4. Run this command:');
  console.log('      await window.electronAPI.auth.getToken().then(r => console.log(r.token))');
  console.log('\n   5. Copy the token output');
  console.log('   6. Set it as environment variable:');
  console.log('      export TEST_CLERK_AUTH_TOKEN="your-token-here"');
  console.log('\n   7. Run the test:');
  console.log('      npm test -- gateway-proxy-routing.integration.test.ts');
} else {
  // Unencrypted - decode from base64
  const token = Buffer.from(storedValue, 'base64').toString('utf-8');
  console.log('\n✅ Token (unencrypted):');
  console.log('   ' + token.substring(0, 50) + '...');
  console.log('\n📝 To run the test:');
  console.log('   export TEST_CLERK_AUTH_TOKEN="' + token + '"');
  console.log('   npm test -- gateway-proxy-routing.integration.test.ts');
}

console.log('\n');
