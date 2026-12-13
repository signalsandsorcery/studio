#!/usr/bin/env node
/**
 * Safe wrapper for electron:dev that includes defensive checks
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const { isPortInUse, waitForPortAvailable, killProcessOnPort } = require('./utils/port-checker');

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

async function ensurePortsAvailable() {
  const ports = {
    5173: 'Vite dev server'
  };
  
  for (const [port, service] of Object.entries(ports)) {
    const portNum = parseInt(port);
    if (await isPortInUse(portNum)) {
      log(`⚠️  Port ${port} (${service}) is in use, attempting to free it...`, colors.yellow);
      
      const killed = killProcessOnPort(portNum);
      if (killed) {
        const available = await waitForPortAvailable(portNum, 3000);
        if (available) {
          log(`✓ Port ${port} freed successfully`, colors.green);
        } else {
          log(`❌ Failed to free port ${port}`, colors.red);
          throw new Error(`Cannot free port ${port}`);
        }
      } else {
        log(`❌ Could not kill process on port ${port}`, colors.red);
        throw new Error(`Port ${port} is blocked`);
      }
    }
  }
  
  log('✓ All required ports are available', colors.green);
}

async function startWithRetry(command, args, options, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    log(`\n🚀 Starting attempt ${attempt}/${retries}...`, colors.cyan);
    
    try {
      // Ensure the dev port is available before each attempt
      await ensurePortsAvailable();
      
      return new Promise((resolve, reject) => {
        const proc = spawn(command, args, options);
        
        let startupTimeout;
        let hasStarted = false;
        
        // Set a timeout to check if the process started successfully
        startupTimeout = setTimeout(() => {
          if (!hasStarted) {
            log('⏱️  Startup is taking longer than expected...', colors.yellow);
          }
        }, 10000);
        
        proc.stdout?.on('data', (data) => {
          const output = data.toString();
          
          // Check for successful startup indicators
          if (output.includes('Local:') || output.includes('ready in') || output.includes('Electron app started')) {
            if (!hasStarted) {
              hasStarted = true;
              clearTimeout(startupTimeout);
              log('✅ Application started successfully!', colors.green);
            }
          }
          
          // Forward output
          process.stdout.write(data);
        });
        
        proc.stderr?.on('data', (data) => {
          const error = data.toString();
          
          // Check for known errors
          if (error.includes('EADDRINUSE')) {
            log('❌ Port conflict detected during startup', colors.red);
          }
          
          // Forward error output
          process.stderr.write(data);
        });
        
        proc.on('error', (error) => {
          clearTimeout(startupTimeout);
          reject(error);
        });
        
        proc.on('exit', (code, signal) => {
          clearTimeout(startupTimeout);
          
          if (code === 0 || signal === 'SIGTERM' || signal === 'SIGINT') {
            resolve();
          } else {
            reject(new Error(`Process exited with code ${code}`));
          }
        });
        
        // Handle Ctrl+C
        process.on('SIGINT', () => {
          log('\n🛑 Shutting down gracefully...', colors.yellow);
          proc.kill('SIGTERM');
          
          setTimeout(() => {
            if (!proc.killed) {
              log('⚠️  Force killing process...', colors.yellow);
              proc.kill('SIGKILL');
            }
          }, 5000);
        });
      });
    } catch (error) {
      log(`❌ Attempt ${attempt} failed: ${error.message}`, colors.red);
      
      if (attempt < retries) {
        log(`⏳ Waiting 5 seconds before retry...`, colors.cyan);
        await new Promise(resolve => setTimeout(resolve, 5000));
      } else {
        throw error;
      }
    }
  }
}

async function main() {
  log('=== Signals & Sorcery Safe Development Starter ===', colors.bright + colors.magenta);
  
  try {
    // Run pre-start checks
    log('\n📋 Running pre-start validation...', colors.cyan);
    
    try {
      execSync('node scripts/pre-start.js', {
        cwd: path.join(__dirname, '..'),
        stdio: 'inherit'
      });
    } catch (error) {
      if (error.status === 1) {
        log('\n❌ Critical validation failures! Cannot continue.', colors.red);
        process.exit(1);
      } else if (error.status === 2) {
        log('\n⚠️  Non-critical issues detected. Proceeding with caution...', colors.yellow);
      }
    }
    
    // Start the development server with retry logic
    const projectRoot = path.join(__dirname, '..');
    await startWithRetry('npm', ['run', 'electron:dev'], {
      cwd: projectRoot,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: true
    });
    
  } catch (error) {
    log(`\n❌ Failed to start after all retries: ${error.message}`, colors.red);
    log('\nTroubleshooting tips:', colors.cyan);
    log('  1. Check if ports 5173 and 8765 are in use', colors.white);
    log('  2. Run: npm run dev:force to force kill existing processes', colors.white);
    log('  3. Check the crash logs in crash-diagnostic.log', colors.white);
    log('  4. Ensure all dependencies are installed: npm install', colors.white);
    process.exit(1);
  }
}

// Run the safe starter
main();