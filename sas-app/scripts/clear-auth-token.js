#!/usr/bin/env node
/**
 * Clear the stored Clerk authentication token
 * Run this to test the "not logged in" state
 */

const Store = require('electron-store');

// Use the same app name as the Electron app
const store = new Store({ name: 'config' });
const TOKEN_KEY = 'clerk_id_token';

console.log('Checking for stored token...');
console.log('Store path:', store.path);

const hasToken = store.has(TOKEN_KEY);

if (hasToken) {
  console.log('✓ Found stored token');
  store.delete(TOKEN_KEY);
  store.delete(`${TOKEN_KEY}_encrypted`);
  console.log('✓ Token cleared successfully');
  console.log('\nYou can now restart the app to test the "not logged in" overlay');
} else {
  console.log('✗ No token found - already logged out');
  console.log('\nAvailable keys:', store.store ? Object.keys(store.store) : 'none');
}
