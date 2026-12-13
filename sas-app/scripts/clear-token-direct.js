#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');

const configPath = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'signals-and-sorcery',
  'config.json'
);

console.log('Config path:', configPath);

try {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  console.log('Before:', Object.keys(config));

  if ('clerk_id_token' in config) {
    delete config.clerk_id_token;
    delete config.clerk_id_token_encrypted;

    fs.writeFileSync(configPath, JSON.stringify(config, null, '\t'));
    console.log('✓ Token removed successfully');
    console.log('After:', Object.keys(config));
  } else {
    console.log('✗ No token found');
  }
} catch (error) {
  console.error('Error:', error.message);
}
