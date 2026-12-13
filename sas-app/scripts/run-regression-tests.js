#!/usr/bin/env node

/**
 * CLI script to run regression tests
 * Usage: node scripts/run-regression-tests.js
 */

const { RegressionTestRunner } = require('../dist/test/run-regression-tests');
const fs = require('fs');
const path = require('path');

async function main() {
  console.log('🧪 Running Regression Tests...\n');
  
  const runner = new RegressionTestRunner();
  
  try {
    const results = await runner.runTests();
    const report = runner.generateReport();
    const status = runner.getCriticalTestStatus();
    
    // Print report to console
    console.log(report);
    
    // Save report to file
    const reportsDir = path.join(__dirname, '..', 'test-reports');
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }
    
    const reportFile = path.join(reportsDir, `regression-report-${Date.now()}.md`);
    fs.writeFileSync(reportFile, report);
    console.log(`\n📄 Report saved to: ${reportFile}`);
    
    // Check critical tests
    console.log('\n🔍 Critical Test Status:');
    for (const [test, passing] of Object.entries(status)) {
      console.log(`  ${passing ? '✅' : '❌'} ${test}`);
    }
    
    // Exit with error code if any critical tests failed
    const allCriticalPassing = Object.values(status).every(v => v);
    if (!allCriticalPassing) {
      console.log('\n⚠️  Some critical tests are failing!');
      process.exit(1);
    } else {
      console.log('\n✅ All critical tests passing!');
      process.exit(0);
    }
    
  } catch (error) {
    console.error('❌ Error running tests:', error);
    process.exit(1);
  }
}

// Run if called directly
if (require.main === module) {
  main();
}