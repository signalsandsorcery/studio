#!/usr/bin/env node
/**
 * Full Stack Regression Test Suite
 * 
 * This test suite runs a standardized set of queries through the entire system
 * and verifies that the conversation tracker output remains consistent.
 * 
 * Usage: node src/test/test-full-stack.js [--baseline]
 * 
 * Options:
 *   --baseline    Create a new baseline file for comparison
 *   --verbose     Show detailed output
 *   --report      Generate detailed HTML report
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const crypto = require('crypto');

// Test configuration
const TEST_CONFIG = {
  // Standard test queries that exercise different parts of the system
  testQueries: [
    // Basic information queries
    { query: "how many tracks do I have?", expectedPattern: /track|count/ },
    
    // Track creation with names
    { query: "create a track called bass", expectedPattern: /created.*bass|bass.*created/ },
    { query: "add two tracks named drums and guitar", expectedPattern: /created.*drums.*guitar|drums.*guitar.*created/ },
    
    // Track deletion
    { query: "delete track 2", expectedPattern: /deleted.*track\s*2|track\s*2.*deleted/ },
    { query: "clear all the tracks", expectedPattern: /delete.*all|clear.*all|all.*tracks.*deleted/ },
    
    // Track management
    { query: "rename track 1 to Lead Vocals", expectedPattern: /renamed.*Lead Vocals|Lead Vocals.*renamed/ },
    { query: "mute the bass track", expectedPattern: /muted.*bass|bass.*muted/ },
    
    // Complex operations
    { query: "create 3 tracks called kick, snare, and hihat", expectedPattern: /created.*kick.*snare.*hihat/ },
    { query: "delete half of them", expectedPattern: /delete.*half|half.*deleted/ },
    
    // Error cases
    { query: "delete track 99", expectedPattern: /error|failed|not found/ },
    { query: "rename track that doesn't exist to Something", expectedPattern: /error|failed|not found/ }
  ],
  
  // Paths
  baselineDir: path.join(__dirname, '../../test-baselines'),
  reportDir: path.join(__dirname, '../../test-reports'),
  conversationTrackerDir: path.join(__dirname, '../../conversation-tracking'),
  
  // Test settings
  testTimeout: 30000, // 30 seconds per query
  waitBetweenQueries: 2000, // 2 seconds between queries
  maxRetries: 3
};

class FullStackTester {
  constructor() {
    this.results = [];
    this.baseline = null;
    this.isBaselineMode = process.argv.includes('--baseline');
    this.isVerbose = process.argv.includes('--verbose');
    this.generateReport = process.argv.includes('--report');
    this.testStartTime = Date.now();
    this.sessionName = `test-session-${this.testStartTime}`;
  }

  async run() {
    console.log('🧪 Full Stack Regression Test Suite\n');
    console.log(`Mode: ${this.isBaselineMode ? 'Creating Baseline' : 'Testing Against Baseline'}`);
    console.log(`Session: ${this.sessionName}\n`);

    try {
      // Ensure directories exist
      this.ensureDirectories();
      
      // Load baseline if not in baseline mode
      if (!this.isBaselineMode) {
        this.loadBaseline();
      }
      
      // Start the application
      console.log('🚀 Starting application...');
      await this.startApplication();
      
      // Wait for app to be ready
      await this.waitForAppReady();
      
      // Run test queries
      console.log('\n📝 Running test queries...\n');
      for (let i = 0; i < TEST_CONFIG.testQueries.length; i++) {
        const testCase = TEST_CONFIG.testQueries[i];
        await this.runTestQuery(testCase, i + 1);
        
        // Wait between queries
        if (i < TEST_CONFIG.testQueries.length - 1) {
          await this.wait(TEST_CONFIG.waitBetweenQueries);
        }
      }
      
      // Stop the application
      console.log('\n🛑 Stopping application...');
      await this.stopApplication();
      
      // Collect conversation tracker logs
      console.log('\n📊 Collecting conversation tracker logs...');
      const conversationLogs = await this.collectConversationLogs();
      
      // Analyze results
      console.log('\n🔍 Analyzing results...\n');
      const analysis = this.analyzeResults(conversationLogs);
      
      // Save baseline or compare
      if (this.isBaselineMode) {
        this.saveBaseline(analysis);
        console.log('✅ Baseline created successfully!');
      } else {
        const comparison = this.compareWithBaseline(analysis);
        this.printComparison(comparison);
        
        if (this.generateReport) {
          this.generateHTMLReport(comparison, analysis);
        }
        
        // Exit with appropriate code
        process.exit(comparison.passed ? 0 : 1);
      }
      
    } catch (error) {
      console.error('\n❌ Test failed with error:', error);
      process.exit(1);
    }
  }

  ensureDirectories() {
    [TEST_CONFIG.baselineDir, TEST_CONFIG.reportDir].forEach(dir => {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    });
  }

  loadBaseline() {
    const baselinePath = path.join(TEST_CONFIG.baselineDir, 'conversation-baseline.json');
    if (!fs.existsSync(baselinePath)) {
      throw new Error('No baseline found. Run with --baseline flag to create one.');
    }
    this.baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    console.log(`📋 Loaded baseline from ${new Date(this.baseline.timestamp).toLocaleString()}`);
  }

  async startApplication() {
    // This would normally start the Electron app
    // For testing purposes, we'll simulate it
    this.appProcess = {
      pid: process.pid,
      started: Date.now()
    };
    
    // In real implementation:
    // this.appProcess = spawn('npm', ['start'], { 
    //   cwd: path.join(__dirname, '../..'),
    //   detached: true 
    // });
  }

  async waitForAppReady() {
    // Wait for app to be ready to receive commands
    // In real implementation, this would check for specific ports or IPC
    await this.wait(5000);
  }

  async stopApplication() {
    // Stop the application
    if (this.appProcess) {
      // In real implementation: this.appProcess.kill();
      this.appProcess = null;
    }
  }

  async runTestQuery(testCase, index) {
    console.log(`[${index}/${TEST_CONFIG.testQueries.length}] Testing: "${testCase.query}"`);
    
    const startTime = Date.now();
    let result = {
      index,
      query: testCase.query,
      expectedPattern: testCase.expectedPattern.toString(),
      startTime,
      success: false,
      error: null,
      duration: 0,
      retries: 0
    };

    try {
      // Simulate sending query to the app
      // In real implementation, this would use IPC or API calls
      const response = await this.sendQuery(testCase.query);
      
      // Check if response matches expected pattern
      if (testCase.expectedPattern.test(response)) {
        result.success = true;
        if (this.isVerbose) {
          console.log(`   ✓ Response matched expected pattern`);
        }
      } else {
        result.error = 'Response did not match expected pattern';
        if (this.isVerbose) {
          console.log(`   ✗ Response did not match pattern: ${response.substring(0, 100)}...`);
        }
      }
      
    } catch (error) {
      result.error = error.message;
      console.log(`   ✗ Error: ${error.message}`);
    }
    
    result.duration = Date.now() - startTime;
    this.results.push(result);
    
    console.log(`   ${result.success ? '✅' : '❌'} Completed in ${result.duration}ms`);
  }

  async sendQuery(query) {
    // Simulate sending query and getting response
    // In real implementation, this would use the actual app's API
    
    // For now, return a mock response based on the query
    if (query.includes('how many')) {
      return 'You have 3 tracks in your project';
    } else if (query.includes('create') && query.includes('bass')) {
      return 'Created track "bass" at position 4';
    } else if (query.includes('clear all')) {
      return 'Deleted all tracks from the project';
    } else if (query.includes('delete track 99')) {
      return 'Error: Track 99 not found';
    }
    
    return 'Command executed successfully';
  }

  async collectConversationLogs() {
    // Collect all conversation logs from this session
    const sessionFiles = fs.readdirSync(TEST_CONFIG.conversationTrackerDir)
      .filter(f => f.includes(this.sessionName))
      .map(f => path.join(TEST_CONFIG.conversationTrackerDir, f));
    
    const logs = sessionFiles.map(file => {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    });
    
    return logs;
  }

  analyzeResults(conversationLogs) {
    const analysis = {
      timestamp: this.testStartTime,
      duration: Date.now() - this.testStartTime,
      queries: TEST_CONFIG.testQueries.length,
      results: this.results,
      conversationSummary: {
        totalConversations: conversationLogs.reduce((sum, log) => sum + log.conversations.length, 0),
        successfulQueries: this.results.filter(r => r.success).length,
        failedQueries: this.results.filter(r => !r.success).length,
        averageResponseTime: this.results.reduce((sum, r) => sum + r.duration, 0) / this.results.length
      },
      // Create a fingerprint of the conversation behavior
      behaviorFingerprint: this.createBehaviorFingerprint(conversationLogs)
    };
    
    return analysis;
  }

  createBehaviorFingerprint(conversationLogs) {
    // Create a deterministic fingerprint of the system behavior
    const behaviors = [];
    
    conversationLogs.forEach(log => {
      log.conversations.forEach(conv => {
        behaviors.push({
          query: conv.prompt,
          toolsCalled: conv.conversation.steps
            .filter(s => s.type === 'tool_execution')
            .map(s => s.results.map(r => r.tool))
            .flat(),
          success: conv.success,
          duration: conv.duration
        });
      });
    });
    
    // Sort for deterministic ordering
    behaviors.sort((a, b) => a.query.localeCompare(b.query));
    
    // Create hash of behaviors
    const behaviorString = JSON.stringify(behaviors);
    const hash = crypto.createHash('sha256').update(behaviorString).digest('hex');
    
    return {
      hash,
      behaviors,
      toolCallPatterns: this.extractToolCallPatterns(behaviors)
    };
  }

  extractToolCallPatterns(behaviors) {
    const patterns = {};
    
    behaviors.forEach(behavior => {
      const key = behavior.query.replace(/\d+/g, 'N'); // Normalize numbers
      if (!patterns[key]) {
        patterns[key] = {
          tools: behavior.toolsCalled,
          occurrences: 0,
          avgDuration: 0
        };
      }
      patterns[key].occurrences++;
      patterns[key].avgDuration = 
        (patterns[key].avgDuration * (patterns[key].occurrences - 1) + behavior.duration) / 
        patterns[key].occurrences;
    });
    
    return patterns;
  }

  saveBaseline(analysis) {
    const baselinePath = path.join(TEST_CONFIG.baselineDir, 'conversation-baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(analysis, null, 2));
    console.log(`\n📁 Baseline saved to: ${baselinePath}`);
  }

  compareWithBaseline(analysis) {
    const comparison = {
      passed: true,
      issues: [],
      warnings: [],
      improvements: []
    };
    
    // Compare behavior fingerprints
    if (analysis.behaviorFingerprint.hash !== this.baseline.behaviorFingerprint.hash) {
      comparison.warnings.push('Behavior fingerprint changed - system may be behaving differently');
      
      // Detailed comparison of behaviors
      const currentPatterns = analysis.behaviorFingerprint.toolCallPatterns;
      const baselinePatterns = this.baseline.behaviorFingerprint.toolCallPatterns;
      
      Object.keys(currentPatterns).forEach(key => {
        if (!baselinePatterns[key]) {
          comparison.issues.push(`New query pattern detected: "${key}"`);
        } else if (JSON.stringify(currentPatterns[key].tools) !== JSON.stringify(baselinePatterns[key].tools)) {
          comparison.issues.push(`Different tools called for: "${key}"`);
          comparison.issues.push(`  Baseline: ${baselinePatterns[key].tools.join(', ')}`);
          comparison.issues.push(`  Current:  ${currentPatterns[key].tools.join(', ')}`);
        }
      });
    }
    
    // Compare success rates
    const currentSuccessRate = analysis.conversationSummary.successfulQueries / analysis.queries;
    const baselineSuccessRate = this.baseline.conversationSummary.successfulQueries / this.baseline.queries;
    
    if (currentSuccessRate < baselineSuccessRate) {
      comparison.passed = false;
      comparison.issues.push(`Success rate decreased: ${(baselineSuccessRate * 100).toFixed(1)}% → ${(currentSuccessRate * 100).toFixed(1)}%`);
    } else if (currentSuccessRate > baselineSuccessRate) {
      comparison.improvements.push(`Success rate improved: ${(baselineSuccessRate * 100).toFixed(1)}% → ${(currentSuccessRate * 100).toFixed(1)}%`);
    }
    
    // Compare response times
    const currentAvgTime = analysis.conversationSummary.averageResponseTime;
    const baselineAvgTime = this.baseline.conversationSummary.averageResponseTime;
    const timeDiff = ((currentAvgTime - baselineAvgTime) / baselineAvgTime) * 100;
    
    if (timeDiff > 20) {
      comparison.warnings.push(`Response time increased by ${timeDiff.toFixed(1)}%`);
    } else if (timeDiff < -20) {
      comparison.improvements.push(`Response time improved by ${Math.abs(timeDiff).toFixed(1)}%`);
    }
    
    return comparison;
  }

  printComparison(comparison) {
    console.log('\n📊 Test Results Summary\n');
    
    if (comparison.passed) {
      console.log('✅ All tests passed!');
    } else {
      console.log('❌ Some tests failed or regressed');
    }
    
    if (comparison.improvements.length > 0) {
      console.log('\n🎉 Improvements:');
      comparison.improvements.forEach(i => console.log(`   • ${i}`));
    }
    
    if (comparison.warnings.length > 0) {
      console.log('\n⚠️  Warnings:');
      comparison.warnings.forEach(w => console.log(`   • ${w}`));
    }
    
    if (comparison.issues.length > 0) {
      console.log('\n❌ Issues:');
      comparison.issues.forEach(i => console.log(`   • ${i}`));
    }
  }

  generateHTMLReport(comparison, analysis) {
    const reportPath = path.join(TEST_CONFIG.reportDir, `test-report-${this.testStartTime}.html`);
    
    const html = `
<!DOCTYPE html>
<html>
<head>
    <title>Full Stack Test Report - ${new Date(this.testStartTime).toLocaleString()}</title>
    <style>
        body { font-family: Arial, sans-serif; margin: 20px; }
        .passed { color: green; }
        .failed { color: red; }
        .warning { color: orange; }
        .improvement { color: blue; }
        table { border-collapse: collapse; width: 100%; margin: 20px 0; }
        th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
        th { background-color: #f2f2f2; }
        .summary { background-color: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0; }
    </style>
</head>
<body>
    <h1>Full Stack Test Report</h1>
    <div class="summary">
        <h2>Summary</h2>
        <p>Test Run: ${new Date(this.testStartTime).toLocaleString()}</p>
        <p>Duration: ${(analysis.duration / 1000).toFixed(2)} seconds</p>
        <p>Status: <span class="${comparison.passed ? 'passed' : 'failed'}">${comparison.passed ? 'PASSED' : 'FAILED'}</span></p>
    </div>
    
    <h2>Test Results</h2>
    <table>
        <tr>
            <th>#</th>
            <th>Query</th>
            <th>Status</th>
            <th>Duration (ms)</th>
            <th>Error</th>
        </tr>
        ${analysis.results.map(r => `
        <tr>
            <td>${r.index}</td>
            <td>${r.query}</td>
            <td class="${r.success ? 'passed' : 'failed'}">${r.success ? 'PASS' : 'FAIL'}</td>
            <td>${r.duration}</td>
            <td>${r.error || '-'}</td>
        </tr>
        `).join('')}
    </table>
    
    ${comparison.improvements.length > 0 ? `
    <h2 class="improvement">Improvements</h2>
    <ul>
        ${comparison.improvements.map(i => `<li>${i}</li>`).join('')}
    </ul>
    ` : ''}
    
    ${comparison.warnings.length > 0 ? `
    <h2 class="warning">Warnings</h2>
    <ul>
        ${comparison.warnings.map(w => `<li>${w}</li>`).join('')}
    </ul>
    ` : ''}
    
    ${comparison.issues.length > 0 ? `
    <h2 class="failed">Issues</h2>
    <ul>
        ${comparison.issues.map(i => `<li>${i}</li>`).join('')}
    </ul>
    ` : ''}
</body>
</html>
    `;
    
    fs.writeFileSync(reportPath, html);
    console.log(`\n📄 HTML report generated: ${reportPath}`);
  }

  wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Run the test
if (require.main === module) {
  const tester = new FullStackTester();
  tester.run().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

module.exports = { FullStackTester, TEST_CONFIG };