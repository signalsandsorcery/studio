#!/usr/bin/env node
/**
 * Development helper script with defensive startup checks
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { isPortInUse, findProcessUsingPort, killProcessOnPort, waitForPortAvailable } = require('./utils/port-checker');

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m'
};

function log(message, color = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

async function checkPorts() {
  log('🔍 Checking required ports...', colors.cyan);
  
  const requiredPorts = {
    5173: 'Vite dev server'
  };
  
  const portIssues = [];
  
  for (const [port, service] of Object.entries(requiredPorts)) {
    const inUse = await isPortInUse(parseInt(port));
    if (inUse) {
      const process = findProcessUsingPort(port);
      portIssues.push({ port, service, process });
      log(`  ❌ Port ${port} (${service}) is in use`, colors.red);
      if (process) {
        log(`     ${process}`, colors.yellow);
      }
    } else {
      log(`  ✓ Port ${port} (${service}) is available`, colors.green);
    }
  }
  
  return portIssues;
}

async function handlePortConflicts(portIssues, forceKill) {
  if (portIssues.length === 0) {
    return true;
  }
  
  log('\n⚠️  Port conflicts detected!', colors.yellow);
  
  if (!forceKill) {
    log('Options:', colors.cyan);
    log('  1. Run with --force to kill conflicting processes');
    log('  2. Run with --skip-port-check to ignore (risky)');
    log('  3. Manually stop the conflicting processes');
    log('\nExample: npm run dev:force', colors.green);
    return false;
  }
  
  log('🔧 Attempting to free ports...', colors.cyan);
  
  for (const issue of portIssues) {
    log(`  Killing process on port ${issue.port}...`, colors.yellow);
    const killed = killProcessOnPort(issue.port);
    
    if (killed) {
      // Wait for port to be freed
      const available = await waitForPortAvailable(issue.port, 3000);
      if (available) {
        log(`  ✓ Port ${issue.port} freed successfully`, colors.green);
      } else {
        log(`  ❌ Failed to free port ${issue.port}`, colors.red);
        return false;
      }
    } else {
      log(`  ❌ Could not kill process on port ${issue.port}`, colors.red);
      return false;
    }
  }
  
  return true;
}

function checkEnvironment() {
  log('🔍 Checking environment...', colors.cyan);
  
  const issues = [];
  
  // Check Node version
  const nodeVersion = process.version;
  const majorVersion = parseInt(nodeVersion.split('.')[0].substring(1));
  if (majorVersion < 16) {
    issues.push(`Node.js version ${nodeVersion} is too old. Please use Node.js 16 or higher.`);
  } else {
    log(`  ✓ Node.js ${nodeVersion}`, colors.green);
  }
  
  // Check if package.json exists
  const projectRoot = path.join(__dirname, '..');
  if (!fs.existsSync(path.join(projectRoot, 'package.json'))) {
    issues.push('Not in the sas-app project directory');
  } else {
    log('  ✓ Project directory confirmed', colors.green);
  }
  
  // Check if node_modules exists
  if (!fs.existsSync(path.join(projectRoot, 'node_modules'))) {
    issues.push('Dependencies not installed. Run: npm install');
  } else {
    log('  ✓ Dependencies installed', colors.green);
  }
  
  return issues;
}

function startDevelopment() {
  log('\n🚀 Starting Signals & Sorcery in development mode...', colors.bright + colors.blue);
  
  const projectRoot = path.join(__dirname, '..');
  
  // Start the development server
  const devProcess = spawn('npm', ['run', 'electron:dev'], {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: true
  });
  
  devProcess.on('error', (error) => {
    log(`❌ Failed to start: ${error.message}`, colors.red);
    process.exit(1);
  });
  
  devProcess.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      log(`❌ Process exited with code ${code}`, colors.red);
    }
  });
  
  // Handle Ctrl+C gracefully
  process.on('SIGINT', () => {
    log('\n🛑 Shutting down...', colors.yellow);
    devProcess.kill('SIGTERM');
    process.exit(0);
  });
}

async function main() {
  log('=== Signals & Sorcery Development Helper ===', colors.bright + colors.magenta);
  log('Performing defensive startup checks...\n', colors.cyan);
  
  const args = process.argv.slice(2);
  const forceKill = args.includes('--force') || args.includes('-f');
  const skipPortCheck = args.includes('--skip-port-check');
  const checkOnly = args.includes('--check-only');
  
  if (args.includes('--help') || args.includes('-h')) {
    log('\nUsage: node scripts/dev.js [options]');
    log('\nOptions:');
    log('  -f, --force              Free the dev ports by stopping what holds them');
    log('  --skip-port-check        Skip checking for port conflicts');
    log('  --check-only             Only run checks, don\'t start development');
    log('  -h, --help               Show this help message');
    log('\nThis script performs defensive checks before starting the development server.');
    return;
  }
  
  // Step 1: Check environment
  const envIssues = checkEnvironment();
  if (envIssues.length > 0) {
    log('\n❌ Environment issues detected:', colors.red);
    envIssues.forEach(issue => log(`  - ${issue}`, colors.red));
    process.exit(1);
  }
  
  // Step 2: Check for port conflicts
  let portsClear = true;
  if (!skipPortCheck) {
    const portIssues = await checkPorts();
    if (portIssues.length > 0) {
      portsClear = await handlePortConflicts(portIssues, forceKill);
      if (!portsClear && !checkOnly) {
        process.exit(1);
      }
    }
  } else {
    log('⚠️  Skipping port checks', colors.yellow);
  }
  
  if (checkOnly) {
    log('\n=== Check Complete ===', colors.bright);
    if (portsClear) {
      log('✓ All checks passed! Ready to start development.', colors.green);
    } else {
      log('❌ Some checks failed. Use --force to override.', colors.red);
    }
    return;
  }
  
  // Step 3: Start development
  if (portsClear) {
    startDevelopment();
  }
}

// Run the script
main().catch(error => {
  log(`\n❌ Unexpected error: ${error.message}`, colors.red);
  process.exit(1);
});