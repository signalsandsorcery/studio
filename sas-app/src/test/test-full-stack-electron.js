#!/usr/bin/env node
/**
 * Full Stack Electron Integration Test
 * 
 * This script actually runs the Electron app and sends queries through IPC
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');

// Import base test configuration
const { TEST_CONFIG } = require('./test-full-stack');

class ElectronIntegrationTester {
  constructor() {
    this.appProcess = null;
    this.results = [];
    this.conversationLogs = [];
  }

  async runTests() {
    console.log('🧪 Starting Electron Integration Tests\n');
    
    try {
      // Start Electron app in test mode
      await this.startElectronApp();
      
      // Wait for app to be ready
      await this.waitForReady();
      
      // Run each test query
      for (const testCase of TEST_CONFIG.testQueries) {
        await this.runTestCase(testCase);
      }
      
      // Collect results
      await this.collectResults();
      
      // Stop app
      await this.stopElectronApp();
      
      // Analyze and report
      this.generateReport();
      
    } catch (error) {
      console.error('Test failed:', error);
      if (this.appProcess) {
        this.appProcess.kill();
      }
      process.exit(1);
    }
  }

  async startElectronApp() {
    console.log('🚀 Starting Electron app...');
    
    // Set environment variable to indicate test mode
    const env = { ...process.env, CHAT_TEST_MODE: 'true' };
    
    // shell:true on Windows — npm is a .cmd shim there, ENOENT without it.
    this.appProcess = spawn('npm', ['start'], {
      cwd: path.join(__dirname, '../..'),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32'
    });
    
    // Capture app output
    this.appProcess.stdout.on('data', (data) => {
      if (process.env.VERBOSE) {
        console.log(`[APP] ${data.toString().trim()}`);
      }
    });
    
    this.appProcess.stderr.on('data', (data) => {
      console.error(`[APP ERROR] ${data.toString().trim()}`);
    });
    
    this.appProcess.on('close', (code) => {
      console.log(`App process exited with code ${code}`);
    });
  }

  async waitForReady() {
    console.log('⏳ Waiting for app to be ready...');
    
    // Wait for specific indicator that app is ready
    // This could be a specific log message or IPC signal
    let retries = 0;
    const maxRetries = 30; // 30 seconds
    
    while (retries < maxRetries) {
      // Check if app is responding
      const isReady = await this.checkAppReady();
      if (isReady) {
        console.log('✅ App is ready!');
        return;
      }
      
      await this.wait(1000);
      retries++;
    }
    
    throw new Error('App did not become ready in time');
  }

  async checkAppReady() {
    // Check if conversation tracker directory exists and is accessible
    try {
      const trackerDir = path.join(__dirname, '../../conversation-tracking');
      return fs.existsSync(trackerDir);
    } catch (error) {
      return false;
    }
  }

  async runTestCase(testCase) {
    console.log(`\n📝 Testing: "${testCase.query}"`);
    
    const startTime = Date.now();
    
    try {
      // Send query through test API
      const response = await this.sendTestQuery(testCase.query);
      
      // Check response
      const success = testCase.expectedPattern.test(response);
      
      this.results.push({
        query: testCase.query,
        success,
        response: response.substring(0, 200),
        duration: Date.now() - startTime,
        timestamp: new Date().toISOString()
      });
      
      console.log(`   ${success ? '✅' : '❌'} ${success ? 'Passed' : 'Failed'}`);
      
      // Wait between queries
      await this.wait(2000);
      
    } catch (error) {
      console.log(`   ❌ Error: ${error.message}`);
      this.results.push({
        query: testCase.query,
        success: false,
        error: error.message,
        duration: Date.now() - startTime,
        timestamp: new Date().toISOString()
      });
    }
  }

  async sendTestQuery(query) {
    // Write query to a test input file that the app monitors
    const testInputFile = path.join(__dirname, '../../test-input.json');
    const testOutputFile = path.join(__dirname, '../../test-output.json');
    
    // Clear previous output
    if (fs.existsSync(testOutputFile)) {
      fs.unlinkSync(testOutputFile);
    }
    
    // Write new query
    fs.writeFileSync(testInputFile, JSON.stringify({
      query,
      timestamp: Date.now(),
      testId: Math.random().toString(36).substr(2, 9)
    }));
    
    // Wait for response
    let retries = 0;
    const maxRetries = 30; // 30 seconds
    
    while (retries < maxRetries) {
      if (fs.existsSync(testOutputFile)) {
        const response = JSON.parse(fs.readFileSync(testOutputFile, 'utf8'));
        return response.message || response.content || JSON.stringify(response);
      }
      
      await this.wait(1000);
      retries++;
    }
    
    throw new Error('No response received from app');
  }

  async collectResults() {
    console.log('\n📊 Collecting conversation logs...');
    
    // Find all conversation files created during this test run
    const trackerDir = path.join(__dirname, '../../conversation-tracking');
    const testStartTime = this.results[0]?.timestamp || new Date().toISOString();
    
    const files = fs.readdirSync(trackerDir)
      .filter(f => f.endsWith('.json'))
      .map(f => ({
        name: f,
        path: path.join(trackerDir, f),
        stats: fs.statSync(path.join(trackerDir, f))
      }))
      .filter(f => f.stats.mtime > new Date(testStartTime))
      .sort((a, b) => a.stats.mtime - b.stats.mtime);
    
    // Read conversation logs
    this.conversationLogs = files.map(f => {
      const content = fs.readFileSync(f.path, 'utf8');
      return {
        filename: f.name,
        timestamp: f.stats.mtime,
        data: JSON.parse(content)
      };
    });
    
    console.log(`   Found ${this.conversationLogs.length} conversation log(s)`);
  }

  async stopElectronApp() {
    console.log('\n🛑 Stopping Electron app...');
    
    if (this.appProcess) {
      // Send graceful shutdown signal
      this.appProcess.kill('SIGTERM');
      
      // Wait for process to exit
      await new Promise((resolve) => {
        this.appProcess.on('exit', resolve);
        
        // Force kill after 5 seconds
        setTimeout(() => {
          if (this.appProcess && !this.appProcess.killed) {
            console.log('Force killing app process...');
            this.appProcess.kill('SIGKILL');
          }
          resolve();
        }, 5000);
      });
    }
  }

  generateReport() {
    console.log('\n📋 Test Report\n');
    
    const passed = this.results.filter(r => r.success).length;
    const failed = this.results.filter(r => !r.success).length;
    const total = this.results.length;
    
    console.log(`Total Tests: ${total}`);
    console.log(`Passed: ${passed} (${((passed/total)*100).toFixed(1)}%)`);
    console.log(`Failed: ${failed} (${((failed/total)*100).toFixed(1)}%)`);
    
    if (failed > 0) {
      console.log('\nFailed Tests:');
      this.results.filter(r => !r.success).forEach(r => {
        console.log(`  ❌ "${r.query}"`);
        if (r.error) {
          console.log(`     Error: ${r.error}`);
        } else if (r.response) {
          console.log(`     Response: ${r.response}`);
        }
      });
    }
    
    // Save detailed results
    const reportPath = path.join(__dirname, '../../test-reports', `electron-test-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({
      timestamp: new Date().toISOString(),
      results: this.results,
      conversationLogs: this.conversationLogs,
      summary: {
        total,
        passed,
        failed,
        passRate: (passed/total)*100
      }
    }, null, 2));
    
    console.log(`\nDetailed report saved to: ${reportPath}`);
    
    // Exit with appropriate code
    process.exit(failed > 0 ? 1 : 0);
  }

  wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Add test mode handler to the main app
function setupTestMode() {
  if (process.env.CHAT_TEST_MODE === 'true') {
    console.log('Running in test mode');
    
    // Monitor test input file
    const testInputFile = path.join(__dirname, '../../test-input.json');
    const testOutputFile = path.join(__dirname, '../../test-output.json');
    
    // Watch for test queries
    if (fs.existsSync(testInputFile)) {
      fs.watchFile(testInputFile, async (curr, prev) => {
        if (curr.mtime > prev.mtime) {
          const input = JSON.parse(fs.readFileSync(testInputFile, 'utf8'));
          
          // Process the query through the normal chat flow
          // This would need to be integrated with the actual ChatPage component
          const response = await processTestQuery(input.query);
          
          // Write response
          fs.writeFileSync(testOutputFile, JSON.stringify({
            query: input.query,
            response,
            timestamp: Date.now()
          }));
        }
      });
    }
  }
}

// Placeholder for actual query processing
async function processTestQuery(query) {
  // This would need to be connected to the actual chat processing logic
  return `Processed: ${query}`;
}

// Run if called directly
if (require.main === module) {
  const tester = new ElectronIntegrationTester();
  tester.runTests();
}

module.exports = { ElectronIntegrationTester, setupTestMode };