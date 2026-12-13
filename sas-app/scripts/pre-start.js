#!/usr/bin/env node
/**
 * Pre-start validation script
 * Runs all defensive checks before starting any services
 */

const path = require('path');
const fs = require('fs');
const { isPortInUse, checkPorts } = require('./utils/port-checker');
const { getSystemInfo } = require('./utils/process-checker');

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

function formatBytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

async function runChecks() {
  log('=== Signals & Sorcery Pre-Start Validation ===', colors.bright + colors.magenta);
  log('Running comprehensive system checks...\n', colors.cyan);
  
  const report = {
    timestamp: new Date().toISOString(),
    checks: {
      environment: { passed: true, issues: [] },
      dependencies: { passed: true, issues: [] },
      ports: { passed: true, issues: [] },
      resources: { passed: true, issues: [] }
    },
    system: getSystemInfo()
  };
  
  // 1. Environment Checks
  log('📋 Environment Checks', colors.bright);
  
  // Node version
  const nodeVersion = process.version;
  const majorVersion = parseInt(nodeVersion.split('.')[0].substring(1));
  if (majorVersion < 16) {
    report.checks.environment.passed = false;
    report.checks.environment.issues.push(`Node.js ${nodeVersion} is too old (requires 16+)`);
    log(`  ❌ Node.js ${nodeVersion} (requires 16+)`, colors.red);
  } else {
    log(`  ✓ Node.js ${nodeVersion}`, colors.green);
  }
  
  // Project directory
  const projectRoot = path.join(__dirname, '..');
  if (!fs.existsSync(path.join(projectRoot, 'package.json'))) {
    report.checks.environment.passed = false;
    report.checks.environment.issues.push('Invalid project directory');
    log('  ❌ Invalid project directory', colors.red);
  } else {
    log('  ✓ Valid project directory', colors.green);
  }
  
  // Platform
  log(`  ℹ Platform: ${process.platform}`, colors.cyan);
  
  // 2. Dependencies Checks
  log('\n📦 Dependencies Checks', colors.bright);
  
  // node_modules
  if (!fs.existsSync(path.join(projectRoot, 'node_modules'))) {
    report.checks.dependencies.passed = false;
    report.checks.dependencies.issues.push('Dependencies not installed');
    log('  ❌ Dependencies not installed (run: npm install)', colors.red);
  } else {
    log('  ✓ Dependencies installed', colors.green);
  }
  
  // Electron
  const electronPath = path.join(projectRoot, 'node_modules', 'electron');
  if (!fs.existsSync(electronPath)) {
    report.checks.dependencies.passed = false;
    report.checks.dependencies.issues.push('Electron not found');
    log('  ❌ Electron not found', colors.red);
  } else {
    log('  ✓ Electron installed', colors.green);
  }
  
  // 3. Port Checks
  log('\n🔌 Port Availability', colors.bright);
  
  const requiredPorts = [5173];
  const portStatus = await checkPorts(requiredPorts);
  
  for (const [port, status] of Object.entries(portStatus)) {
    if (status.inUse) {
      report.checks.ports.passed = false;
      report.checks.ports.issues.push(`Port ${port} is in use`);
      log(`  ❌ Port ${port} is in use`, colors.red);
      if (status.process) {
        log(`     ${status.process}`, colors.yellow);
      }
    } else {
      log(`  ✓ Port ${port} is available`, colors.green);
    }
  }
  
  // 4. Resource Checks
  log('\n💻 System Resources', colors.bright);
  
  const memUsage = process.memoryUsage();
  log(`  ℹ Heap Used: ${formatBytes(memUsage.heapUsed)}`, colors.cyan);
  log(`  ℹ Heap Total: ${formatBytes(memUsage.heapTotal)}`, colors.cyan);
  
  if (report.system.freeMemory) {
    const freeMB = report.system.freeMemory / 1024 / 1024;
    if (freeMB < 500) {
      report.checks.resources.issues.push('Low system memory');
      log(`  ⚠️  Low free memory: ${freeMB.toFixed(0)} MB`, colors.yellow);
    } else {
      log(`  ✓ Free memory: ${freeMB.toFixed(0)} MB`, colors.green);
    }
  }
  
  // Summary
  log('\n=== Validation Summary ===', colors.bright);
  
  let allPassed = true;
  let criticalFailure = false;
  
  for (const [checkName, checkResult] of Object.entries(report.checks)) {
    const icon = checkResult.passed ? '✓' : '❌';
    const color = checkResult.passed ? colors.green : colors.red;
    
    if (!checkResult.passed) {
      allPassed = false;
      if (['environment', 'dependencies'].includes(checkName)) {
        criticalFailure = true;
      }
    }
    
    log(`${icon} ${checkName.charAt(0).toUpperCase() + checkName.slice(1)}: ${checkResult.passed ? 'PASSED' : 'FAILED'}`, color);
    
    if (checkResult.issues.length > 0) {
      checkResult.issues.forEach(issue => {
        log(`   - ${issue}`, colors.yellow);
      });
    }
  }
  
  // Write report to file
  const reportPath = path.join(projectRoot, '.pre-start-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  
  // Final verdict
  log('\n' + '='.repeat(40), colors.bright);
  
  if (allPassed) {
    log('✅ All checks passed! System is ready.', colors.green);
    log('You can start the development server.', colors.green);
    return 0;
  } else if (criticalFailure) {
    log('❌ Critical failures detected!', colors.red);
    log('Please fix the issues above before starting.', colors.red);
    return 1;
  } else {
    log('⚠️  Some non-critical issues detected.', colors.yellow);
    log('You can start, but may encounter problems.', colors.yellow);
    log('Use --force flag to bypass these checks.', colors.cyan);
    return 2;
  }
}

// Run the checks
runChecks()
  .then(exitCode => {
    process.exit(exitCode);
  })
  .catch(error => {
    log(`\n❌ Unexpected error: ${error.message}`, colors.red);
    process.exit(1);
  });