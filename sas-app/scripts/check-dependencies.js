#!/usr/bin/env node

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('🔍 Checking Signals & Sorcery dependencies...\n');

let hasErrors = false;

// Check Node.js version
try {
  const nodeVersion = process.version;
  const major = parseInt(nodeVersion.split('.')[0].substring(1));
  if (major < 18) {
    console.error(`❌ Node.js 18+ required (found ${nodeVersion})`);
    hasErrors = true;
  } else {
    console.log(`✅ Node.js ${nodeVersion}`);
  }
} catch (error) {
  console.error('❌ Failed to check Node.js version');
  hasErrors = true;
}

// Python no longer required (TypeScript MCP server is embedded)
// Keeping check for informational purposes only
try {
  // Windows convention is `python` (python3 only exists as a Store stub).
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
  const pythonVersion = execSync(`${pythonCmd} --version`, { encoding: 'utf8' }).trim();
  console.log(`✅ ${pythonVersion} (optional)`);
} catch (error) {
  console.log('ℹ️  Python not found (not required for TypeScript MCP)');
}

// Check environment file
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  console.log('✅ .env file exists');
  
  // Check required env vars
  const envContent = fs.readFileSync(envPath, 'utf8');
  const requiredVars = ['VITE_SAS_API_URL', 'VITE_OAUTH_CLIENT_ID'];
  
  requiredVars.forEach(varName => {
    if (!envContent.includes(varName) || envContent.includes(`${varName}=your-`)) {
      console.warn(`⚠️  ${varName} not configured in .env`);
    }
  });
} else {
  console.error('❌ .env file not found (run npm run setup)');
  hasErrors = true;
}

// Check SAS API
const apiUrl = process.env.VITE_SAS_API_URL || 'http://localhost:5000';
console.log(`\n🌐 Checking SAS API at ${apiUrl}...`);
try {
  // NUL is Windows' /dev/null; curl.exe ships with Windows 10+.
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  execSync(`curl -s -o ${nullDevice} -w "%{http_code}" ${apiUrl}/health`, { encoding: 'utf8' });
  console.log('✅ SAS API is reachable');
} catch (error) {
  console.warn('⚠️  SAS API not reachable (start it before running the app)');
}

console.log('\n' + (hasErrors ? '❌ Fix errors before continuing' : '✅ All checks passed!'));