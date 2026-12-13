const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Conversation Tracking and Analysis System with State Validation
 * 
 * This system tracks all test conversations and provides:
 * 1. Detailed logging of each interaction
 * 2. Pattern analysis for failures
 * 3. Actionable improvement suggestions
 * 4. Historical tracking for measuring progress
 * 5. State validation for verifying command effects (optional)
 * 
 * Enhanced features (when enableStateValidation = true):
 * - Pre/post state capture
 * - Expectation validation
 * - State change detection
 * - Pattern analysis for failures
 */

class ConversationTracker {
  constructor(sessionName = 'nlp-test', options = {}) {
    this.sessionName = sessionName;
    this.timestamp = new Date().toISOString();
    this.conversations = [];
    this.failurePatterns = {};
    this.improvementSuggestions = [];
    
    // Enhanced tracking options
    this.enableStateValidation = options.enableStateValidation || false;
    this.stateValidations = [];
    this.learningData = [];
    
    // Create tracking directory
    this.trackingDir = path.join(__dirname, 'conversation-tracking');
    if (!fs.existsSync(this.trackingDir)) {
      fs.mkdirSync(this.trackingDir, { recursive: true });
    }
    
    // Session file
    this.sessionFile = path.join(
      this.trackingDir, 
      `session-${sessionName}-${Date.now()}.json`
    );
  }

  /**
   * Track a conversation (basic method for backwards compatibility)
   */
  trackConversation(conversationData) {
    // If state validation data is provided, use enhanced tracking
    if (conversationData.preState !== undefined || conversationData.postState !== undefined) {
      return this.trackConversationWithState(conversationData);
    }
    
    const tracked = {
      id: `conv-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString(),
      ...conversationData,
      analysis: this.analyzeConversation(conversationData)
    };
    
    this.conversations.push(tracked);
    
    // Real-time save
    this.saveSession();
    
    // Update patterns for failed conversations
    if (tracked.analysis?.execution?.errorOccurred || 
        tracked.analysis?.responseQuality?.hasIssues) {
      this.updateFailurePatterns(tracked);
    }
    
    return tracked;
  }

  /**
   * Enhanced: Track conversation with state validation
   */
  trackConversationWithState(data) {
    const enhanced = {
      ...data,
      stateValidation: {
        preState: data.preState,
        postState: data.postState,
        stateChanged: this.detectStateChange(data.preState, data.postState),
        stateHash: {
          pre: this.hashState(data.preState),
          post: this.hashState(data.postState)
        }
      }
    };

    // Add expectation validation if provided
    if (data.expectations) {
      enhanced.expectationValidation = this.validateExpectations(
        data.expectations,
        data.preState,
        data.postState
      );
      
      // Override success based on expectations
      enhanced.validatedSuccess = data.success && enhanced.expectationValidation.allMet;
    }

    // Flag potential issues
    if (enhanced.success && !enhanced.stateValidation.stateChanged) {
      enhanced.warning = 'Command reported success but no state change detected';
      enhanced.potentialIssue = 'FALSE_POSITIVE';
    }

    if (!enhanced.success && enhanced.stateValidation.stateChanged) {
      enhanced.warning = 'Command reported failure but state changed';
      enhanced.potentialIssue = 'FALSE_NEGATIVE';
    }

    // Analyze for patterns
    if (!enhanced.validatedSuccess) {
      this.analyzeFailurePattern(enhanced);
    }

    // Remove preState and postState from enhanced data to avoid recursion
    const dataForTracking = { ...enhanced };
    delete dataForTracking.preState;
    delete dataForTracking.postState;

    // Track the enhanced conversation using base method
    const tracked = this.trackConversation(dataForTracking);
    
    // Store for learning
    if (this.enableStateValidation) {
      this.stateValidations.push({
        id: tracked.id,
        prompt: data.prompt,
        stateChanged: enhanced.stateValidation.stateChanged,
        expectationsMet: enhanced.expectationValidation?.allMet,
        validationScore: enhanced.expectationValidation?.score
      });
    }

    return tracked;
  }

  /**
   * Enhanced: Hash a state object for quick comparison
   */
  hashState(state) {
    if (!state) return null;
    const stateString = JSON.stringify({
      trackCount: state.tracks?.length || 0,
      itemCount: state.items?.length || 0,
      effectCount: state.effects?.length || 0,
      trackNames: state.tracks?.map(t => t.name).sort() || [],
      tempo: state.tempo
    });
    return crypto.createHash('sha256').update(stateString).digest('hex').substring(0, 16);
  }

  /**
   * Enhanced: Detect if state changed between pre and post
   */
  detectStateChange(preState, postState) {
    if (!preState || !postState) return false;
    
    // Quick hash comparison
    if (this.hashState(preState) !== this.hashState(postState)) {
      return true;
    }
    
    // Detailed comparison for debugging
    const changes = {
      tracks: (preState.tracks?.length || 0) !== (postState.tracks?.length || 0),
      items: (preState.items?.length || 0) !== (postState.items?.length || 0),
      effects: (preState.effects?.length || 0) !== (postState.effects?.length || 0),
      tempo: preState.tempo !== postState.tempo
    };
    
    return Object.values(changes).some(changed => changed);
  }

  /**
   * Enhanced: Validate expectations against state changes
   */
  validateExpectations(expectations, preState, postState) {
    const validation = {
      allMet: true,
      details: [],
      score: 1.0
    };

    if (!expectations || !preState || !postState) {
      return validation;
    }

    // Track count expectation
    if (expectations.trackCount !== undefined) {
      const actual = postState.tracks?.length || 0;
      const met = actual === expectations.trackCount;
      validation.allMet = validation.allMet && met;
      validation.details.push({
        type: 'trackCount',
        expected: expectations.trackCount,
        actual,
        met,
        message: met ? 'Track count matches' : `Expected ${expectations.trackCount} tracks, got ${actual}`
      });
      if (!met) validation.score *= 0.5;
    }

    // Track names expectation
    if (expectations.trackNames) {
      const actualNames = (postState.tracks || []).map(t => t.name);
      const expectedNames = expectations.trackNames;
      const allNamesPresent = expectedNames.every(name => 
        actualNames.some(actual => actual.toLowerCase() === name.toLowerCase())
      );
      
      validation.allMet = validation.allMet && allNamesPresent;
      validation.details.push({
        type: 'trackNames',
        expected: expectedNames,
        actual: actualNames,
        met: allNamesPresent,
        message: allNamesPresent ? 'All expected track names found' : 
          `Missing tracks: ${expectedNames.filter(n => !actualNames.includes(n)).join(', ')}`
      });
      if (!allNamesPresent) validation.score *= 0.7;
    }

    // Item count expectation
    if (expectations.minItemCount !== undefined) {
      const actual = postState.items?.length || 0;
      const met = actual >= expectations.minItemCount;
      validation.allMet = validation.allMet && met;
      validation.details.push({
        type: 'minItemCount',
        expected: expectations.minItemCount,
        actual,
        met,
        message: met ? 'Minimum item count met' : `Expected at least ${expectations.minItemCount} items, got ${actual}`
      });
      if (!met) validation.score *= 0.6;
    }

    // MIDI note count expectation
    if (expectations.minNoteCount !== undefined) {
      const actual = postState.totalNotes || 0;
      const met = actual >= expectations.minNoteCount;
      validation.allMet = validation.allMet && met;
      validation.details.push({
        type: 'minNoteCount',
        expected: expectations.minNoteCount,
        actual,
        met,
        message: met ? 'Minimum note count met' : `Expected at least ${expectations.minNoteCount} notes, got ${actual}`
      });
      if (!met) validation.score *= 0.7;
    }

    // Custom validation function
    if (expectations.validate && typeof expectations.validate === 'function') {
      try {
        const customMet = expectations.validate(preState, postState);
        validation.allMet = validation.allMet && customMet;
        validation.details.push({
          type: 'customValidation',
          met: customMet,
          message: customMet ? 'Custom validation passed' : 'Custom validation failed'
        });
        if (!customMet) validation.score *= 0.5;
      } catch (error) {
        validation.details.push({
          type: 'customValidation',
          met: false,
          message: `Custom validation error: ${error.message}`
        });
        validation.allMet = false;
        validation.score *= 0.3;
      }
    }

    return validation;
  }

  /**
   * Enhanced: Analyze failure patterns for learning
   */
  analyzeFailurePattern(conversation) {
    const patterns = [];

    // Pattern: Duplicate execution
    if (conversation.postState && conversation.preState) {
      const preTrackCount = conversation.preState.tracks?.length || 0;
      const postTrackCount = conversation.postState.tracks?.length || 0;
      
      if (conversation.prompt.includes('two tracks') && postTrackCount === 4) {
        patterns.push({
          type: 'DUPLICATE_EXECUTION',
          confidence: 0.9,
          suggestion: 'Tools may be executing twice. Check retry logic or duplicate calls.',
          evidence: `Expected 2 tracks, got ${postTrackCount}`
        });
      }
    }

    // Pattern: No state change
    if (!conversation.stateValidation?.stateChanged && conversation.success) {
      patterns.push({
        type: 'FALSE_POSITIVE',
        confidence: 0.95,
        suggestion: 'Tool reported success but DAW state unchanged',
        evidence: 'State hash unchanged'
      });
    }

    // Pattern: Partial execution
    if (conversation.expectationValidation && 
        conversation.expectationValidation.score < 1.0 &&
        conversation.expectationValidation.score > 0) {
      patterns.push({
        type: 'PARTIAL_EXECUTION',
        confidence: conversation.expectationValidation.score,
        suggestion: 'Some but not all expected changes occurred',
        evidence: conversation.expectationValidation.details
          .filter(d => !d.met)
          .map(d => d.message)
          .join('; ')
      });
    }

    // Pattern: Wrong track targeting
    if (conversation.expectationValidation?.details) {
      const trackNameIssue = conversation.expectationValidation.details
        .find(d => d.type === 'trackNames' && !d.met);
      if (trackNameIssue) {
        patterns.push({
          type: 'TRACK_TARGETING_ERROR',
          confidence: 0.8,
          suggestion: 'Track naming or selection may be incorrect',
          evidence: trackNameIssue.message
        });
      }
    }

    // Store patterns for analysis
    patterns.forEach(pattern => {
      const key = `${pattern.type}_${conversation.prompt.substring(0, 50)}`;
      if (!this.failurePatterns[key]) {
        this.failurePatterns[key] = {
          pattern,
          occurrences: 0,
          examples: []
        };
      }
      
      const entry = this.failurePatterns[key];
      entry.occurrences++;
      entry.examples.push({
        prompt: conversation.prompt,
        timestamp: conversation.timestamp
      });
    });

    conversation.detectedPatterns = patterns;
    return patterns;
  }

  /**
   * Track planning phase
   */
  trackPlanning(planData) {
    const plan = {
      type: 'execution_plan',
      planId: planData.id,
      timestamp: new Date().toISOString(),
      userQuery: planData.userQuery,
      analysis: planData.analysis,
      steps: planData.steps.map(step => ({
        order: step.order,
        action: step.action,
        tool: step.tool,
        parameters: step.parameters,
        dependencies: step.dependencies,
        expectedResult: step.expectedResult
      })),
      confidence: planData.confidence,
      estimatedDuration: planData.estimatedDuration
    };
    
    // Add to last conversation if available
    if (this.conversations.length > 0) {
      const lastConv = this.conversations[this.conversations.length - 1];
      lastConv.plan = plan;
      this.saveSession();
    }
    
    return plan;
  }

  /**
   * Track plan execution
   */
  trackPlanExecution(planId, results) {
    const execution = {
      type: 'plan_execution',
      planId: planId,
      timestamp: new Date().toISOString(),
      results: results.map(r => ({
        stepId: r.stepId,
        tool: r.tool,
        success: r.success,
        error: r.error,
        output: r.output,
        duration: r.duration
      })),
      overallSuccess: results.every(r => r.success),
      totalDuration: results.reduce((sum, r) => sum + (r.duration || 0), 0)
    };
    
    // Add to last conversation
    if (this.conversations.length > 0) {
      const lastConv = this.conversations[this.conversations.length - 1];
      lastConv.execution = execution;
      this.saveSession();
    }
    
    return execution;
  }

  /**
   * Analyze a conversation for patterns and issues
   */
  analyzeConversation(data) {
    const analysis = {
      queryType: this.classifyQuery(data.prompt),
      execution: this.analyzeExecution(data),
      responseQuality: this.analyzeResponseQuality(data),
      missingElements: [],
      improvementPriority: 'normal',
      actualSuccess: this.determineActualSuccess(data) // Add actual success check
    };

    // Check for missing elements
    if (!data.conversation?.context?.toolsAvailable) {
      analysis.missingElements.push('tools_context');
    }
    
    if (!data.conversation?.steps?.some(s => s.type === 'tool_execution')) {
      analysis.missingElements.push('tool_execution');
    }

    // Determine improvement priority
    if (analysis.execution.errorOccurred || analysis.responseQuality.hasIssues) {
      analysis.improvementPriority = 'high';
    } else if (analysis.missingElements.length > 0) {
      analysis.improvementPriority = 'medium';
    }

    // Add specific recommendations based on analysis
    if (data.success === false && data.partialSuccess === true) {
      analysis.recommendation = 'Some tools succeeded but overall command failed. Check tool dependencies.';
    }

    if (data.conversation?.steps) {
      const errorSteps = data.conversation.steps.filter(s => s.type === 'error');
      if (errorSteps.length > 0) {
        analysis.errorDetails = errorSteps.map(s => ({
          error: s.error,
          timestamp: s.timestamp
        }));
      }
    }

    // Track specific patterns
    if (data.prompt?.toLowerCase().includes('track')) {
      const toolSteps = data.conversation?.steps?.filter(s => s.type === 'tool_execution') || [];
      const trackTools = toolSteps.filter(s => s.tool?.includes('track'));
      
      if (trackTools.length === 0) {
        analysis.missingElements.push('track_creation_tool');
      }
      
      // Check for track naming
      const hasTrackName = data.prompt.match(/"([^"]+)"/);
      if (hasTrackName) {
        const trackName = hasTrackName[1];
        const trackCreated = data.conversation?.steps?.some(s => 
          s.result?.includes(trackName)
        );
        if (!trackCreated) {
          analysis.missingElements.push('track_names');
        }
      }
    }

    return analysis;
  }

  /**
   * Classify the type of query
   */
  classifyQuery(prompt) {
    if (!prompt) return 'unknown';
    
    const lower = prompt.toLowerCase();
    
    if (lower.includes('create') || lower.includes('add') || lower.includes('new')) {
      return 'creation_request';
    }
    if (lower.includes('delete') || lower.includes('remove')) {
      return 'deletion_request';
    }
    if (lower.includes('change') || lower.includes('modify') || lower.includes('set')) {
      return 'modification_request';
    }
    if (lower.includes('list') || lower.includes('show') || lower.includes('get')) {
      return 'query_request';
    }
    if (lower.includes('generate')) {
      return 'generation_request';
    }
    
    return 'action_request';
  }

  /**
   * Analyze execution details
   */
  analyzeExecution(data) {
    const execution = {
      toolCalled: false,
      toolName: null,
      responseGenerated: false,
      errorOccurred: false,
      errorType: null,
      reascriptCallsMade: 0,
      reascriptCalls: [],
      duration: 0
    };

    // Check for tool execution
    if (data.conversation?.steps) {
      const toolSteps = data.conversation.steps.filter(s => s.type === 'tool_execution');
      if (toolSteps.length > 0) {
        execution.toolCalled = true;
        execution.toolName = toolSteps[0].tool;
      }

      // Check for errors
      const errorSteps = data.conversation.steps.filter(s => s.type === 'error');
      if (errorSteps.length > 0) {
        execution.errorOccurred = true;
        execution.errorType = errorSteps[0].error;
      }

      // Check for response
      const responseSteps = data.conversation.steps.filter(s => s.type === 'llm_response');
      if (responseSteps.length > 0) {
        execution.responseGenerated = true;
      }
    }

    // Parse ReaScript calls if available
    if (data.results) {
      data.results.forEach(result => {
        if (result.result?.reascript_calls) {
          execution.reascriptCallsMade += result.result.reascript_calls.length;
          execution.reascriptCalls.push(...result.result.reascript_calls);
        }
      });
    }

    // Calculate duration
    if (data.duration) {
      execution.duration = data.duration;
    }

    return execution;
  }

  /**
   * Analyze response quality
   */
  analyzeResponseQuality(data) {
    const quality = {
      issues: [],
      hasIssues: false
    };

    // Check if tool was called
    if (!data.conversation?.steps?.some(s => s.type === 'tool_execution')) {
      quality.issues.push('no_tool_called');
    }

    // Check if response was generated
    if (!data.conversation?.steps?.some(s => s.type === 'llm_response')) {
      quality.issues.push('no_response');
    }

    // Check for errors
    if (data.error) {
      quality.issues.push('execution_error');
    }

    // Check success flag - but verify it's accurate
    const actualSuccess = this.determineActualSuccess(data);
    if (data.success === false && actualSuccess) {
      quality.issues.push('false_negative_success');
    } else if (data.success === false) {
      quality.issues.push('failed_execution');
    }

    quality.hasIssues = quality.issues.length > 0;
    
    return quality;
  }

  /**
   * Determine actual success by examining tool execution results
   */
  determineActualSuccess(data) {
    const toolExecutions = data.conversation?.steps?.filter(s => s.type === 'tool_execution') || [];
    
    for (const execution of toolExecutions) {
      const response = execution.results?.[0]?.response;
      if (!response?.content?.[0]?.text) continue;
      
      try {
        const result = JSON.parse(response.content[0].text);
        // If any tool succeeded with ReaScript calls, consider it successful
        if (result.success === true && result.reascript_calls?.length > 0) {
          return true;
        }
      } catch (e) {
        // Not JSON, skip
      }
    }
    
    return false;
  }

  /**
   * Update failure patterns
   */
  updateFailurePatterns(tracked) {
    const prompt = tracked.prompt || 'unknown';
    const key = `${tracked.analysis?.queryType}_${tracked.analysis?.execution?.errorType || 'general'}`;
    
    if (!this.failurePatterns[key]) {
      this.failurePatterns[key] = {
        type: tracked.analysis?.queryType,
        error: tracked.analysis?.execution?.errorType,
        count: 0,
        examples: []
      };
    }
    
    this.failurePatterns[key].count++;
    this.failurePatterns[key].examples.push({
      prompt: prompt.substring(0, 100),
      timestamp: tracked.timestamp
    });

    // Keep only recent examples
    if (this.failurePatterns[key].examples.length > 5) {
      this.failurePatterns[key].examples = this.failurePatterns[key].examples.slice(-5);
    }
  }

  /**
   * Enhanced: Generate learning report
   */
  generateLearningReport() {
    const report = {
      timestamp: new Date().toISOString(),
      sessionName: this.sessionName,
      totalConversations: this.conversations.length,
      stateValidations: this.enableStateValidation ? {
        total: this.stateValidations.length,
        withStateChange: this.stateValidations.filter(v => v.stateChanged).length,
        expectationsMet: this.stateValidations.filter(v => v.expectationsMet).length,
        averageScore: this.stateValidations.reduce((sum, v) => 
          sum + (v.validationScore || 0), 0) / (this.stateValidations.length || 1)
      } : null,
      topFailurePatterns: Object.entries(this.failurePatterns)
        .sort((a, b) => (b[1].occurrences || b[1].count || 0) - (a[1].occurrences || a[1].count || 0))
        .slice(0, 10)
        .map(([key, data]) => ({
          pattern: data.pattern?.type || data.type || key,
          occurrences: data.occurrences || data.count || 0,
          confidence: data.pattern?.confidence || 0.5,
          suggestion: data.pattern?.suggestion || 'Review implementation',
          examples: (data.examples || []).slice(0, 3)
        })),
      recommendations: this.generateRecommendations()
    };

    // Save learning report
    const reportPath = path.join(
      this.trackingDir,
      `learning-report-${this.sessionName}-${Date.now()}.json`
    );
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    
    console.log(`\nLearning report saved to: ${reportPath}`);
    return report;
  }

  /**
   * Enhanced: Generate actionable recommendations
   */
  generateRecommendations() {
    const recommendations = [];
    
    if (this.enableStateValidation) {
      // Check for duplicate execution pattern
      const duplicatePattern = Object.values(this.failurePatterns)
        .find(p => p.pattern?.type === 'DUPLICATE_EXECUTION');
      if (duplicatePattern && duplicatePattern.occurrences > 2) {
        recommendations.push({
          priority: 'HIGH',
          issue: 'Duplicate command execution detected',
          action: 'Review retry logic in tool execution layer',
          evidence: `Occurred ${duplicatePattern.occurrences} times`
        });
      }

      // Check for false positives
      const falsePositives = this.stateValidations.filter(v => 
        !v.stateChanged && v.expectationsMet === false
      ).length;
      if (falsePositives > this.stateValidations.length * 0.1) {
        recommendations.push({
          priority: 'MEDIUM',
          issue: 'High rate of false positive successes',
          action: 'Add state validation to tool success criteria',
          evidence: `${falsePositives} false positives out of ${this.stateValidations.length} tests`
        });
      }

      // Check validation scores
      const avgScore = this.stateValidations.reduce((sum, v) => 
        sum + (v.validationScore || 0), 0) / (this.stateValidations.length || 1);
      if (avgScore < 0.7) {
        recommendations.push({
          priority: 'HIGH',
          issue: 'Low overall validation scores',
          action: 'Review tool implementations for partial execution issues',
          evidence: `Average validation score: ${(avgScore * 100).toFixed(1)}%`
        });
      }
    }
    
    // General recommendations based on failure patterns
    const highFailurePatterns = Object.entries(this.failurePatterns)
      .filter(([_, data]) => (data.occurrences || data.count || 0) > 5);
    
    highFailurePatterns.forEach(([key, data]) => {
      recommendations.push({
        priority: 'MEDIUM',
        issue: `Recurring pattern: ${key}`,
        action: `Investigate ${data.occurrences || data.count} occurrences of this pattern`,
        evidence: `Latest examples: ${(data.examples || []).slice(0, 2).map(e => e.prompt).join('; ')}`
      });
    });

    return recommendations;
  }

  /**
   * Calculate comprehensive metrics
   */
  calculateComprehensiveMetrics() {
    const totalConversations = this.conversations.length;
    if (totalConversations === 0) return {};

    const successfulConversations = this.conversations.filter(c => c.success).length;
    const partialSuccesses = this.conversations.filter(c => c.partialSuccess).length;
    const failures = this.conversations.filter(c => !c.success).length;

    // Tool usage metrics
    const toolUsage = {};
    this.conversations.forEach(conv => {
      conv.conversation?.steps?.filter(s => s.type === 'tool_execution').forEach(step => {
        const tool = step.tool;
        if (tool) {
          toolUsage[tool] = (toolUsage[tool] || 0) + 1;
        }
      });
    });

    // Query type breakdown
    const queryTypes = {};
    this.conversations.forEach(conv => {
      const type = conv.analysis?.queryType || 'unknown';
      queryTypes[type] = (queryTypes[type] || 0) + 1;
    });

    // Error analysis
    const errorTypes = {};
    this.conversations.forEach(conv => {
      if (conv.error) {
        const errorType = conv.error.substring(0, 50);
        errorTypes[errorType] = (errorTypes[errorType] || 0) + 1;
      }
    });

    // Average duration
    const durations = this.conversations
      .map(c => c.duration)
      .filter(d => d !== undefined);
    const avgDuration = durations.length > 0 
      ? durations.reduce((sum, d) => sum + d, 0) / durations.length 
      : 0;

    return {
      totalConversations,
      successRate: (successfulConversations / totalConversations * 100).toFixed(1) + '%',
      partialSuccessRate: (partialSuccesses / totalConversations * 100).toFixed(1) + '%',
      failureRate: (failures / totalConversations * 100).toFixed(1) + '%',
      averageDuration: avgDuration.toFixed(0) + 'ms',
      topTools: Object.entries(toolUsage)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([tool, count]) => ({ tool, count })),
      queryTypeBreakdown: queryTypes,
      commonErrors: Object.entries(errorTypes)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
      failurePatterns: Object.keys(this.failurePatterns).length,
      improvementSuggestions: this.improvementSuggestions.length
    };
  }

  /**
   * Generate actionable report
   */
  generateActionableReport() {
    const metrics = this.calculateComprehensiveMetrics();
    
    console.log('\n' + '='.repeat(80));
    console.log('CONVERSATION TRACKING REPORT');
    console.log('='.repeat(80));
    console.log(`Session: ${this.sessionName}`);
    console.log(`Timestamp: ${this.timestamp}`);
    console.log(`Total Conversations: ${metrics.totalConversations}`);
    console.log('\n📊 Performance Metrics:');
    console.log(`  Success Rate: ${metrics.successRate}`);
    console.log(`  Partial Success: ${metrics.partialSuccessRate}`);
    console.log(`  Failure Rate: ${metrics.failureRate}`);
    console.log(`  Avg Duration: ${metrics.averageDuration}`);
    
    if (metrics.topTools?.length > 0) {
      console.log('\n🔧 Most Used Tools:');
      metrics.topTools.forEach(({ tool, count }) => {
        console.log(`  ${tool}: ${count} uses`);
      });
    }
    
    if (metrics.commonErrors?.length > 0) {
      console.log('\n❌ Common Errors:');
      metrics.commonErrors.forEach(([error, count]) => {
        console.log(`  ${error}: ${count} occurrences`);
      });
    }
    
    // Failure patterns
    const topPatterns = Object.entries(this.failurePatterns)
      .sort((a, b) => (b[1].count || 0) - (a[1].count || 0))
      .slice(0, 5);
    
    if (topPatterns.length > 0) {
      console.log('\n🔍 Top Failure Patterns:');
      topPatterns.forEach(([key, data]) => {
        console.log(`  ${key}: ${data.count} occurrences`);
        if (data.examples?.length > 0) {
          console.log(`    Example: "${data.examples[0].prompt}"`);
        }
      });
    }
    
    // Actionable improvements
    console.log('\n💡 Actionable Improvements:');
    
    // Generate improvements based on analysis
    const improvements = this.generateImprovements(metrics);
    improvements.forEach((improvement, index) => {
      console.log(`\n${index + 1}. ${improvement.title}`);
      console.log(`   Priority: ${improvement.priority}`);
      console.log(`   Issue: ${improvement.issue}`);
      console.log(`   Action: ${improvement.action}`);
      if (improvement.expectedImpact) {
        console.log(`   Expected Impact: ${improvement.expectedImpact}`);
      }
    });
    
    console.log('\n' + '='.repeat(80));
    
    // Save full report
    this.saveFullReport();
    
    return metrics;
  }

  /**
   * Generate specific improvements
   */
  generateImprovements(metrics) {
    const improvements = [];
    
    // Based on success rate
    const successRate = parseFloat(metrics.successRate);
    if (successRate < 50) {
      improvements.push({
        title: 'Critical Success Rate Issue',
        priority: 'HIGH',
        issue: `Only ${metrics.successRate} of commands succeed`,
        action: 'Review tool selection logic and error handling',
        expectedImpact: 'Could improve success rate by 20-30%'
      });
    }
    
    // Based on common errors
    if (metrics.commonErrors?.length > 0) {
      const topError = metrics.commonErrors[0];
      improvements.push({
        title: 'Recurring Error Pattern',
        priority: 'HIGH',
        issue: `"${topError[0]}" occurs ${topError[1]} times`,
        action: 'Add specific error handling for this case',
        expectedImpact: `Resolve ${topError[1]} failures`
      });
    }
    
    // Based on failure patterns
    const patternCount = Object.keys(this.failurePatterns).length;
    if (patternCount > 10) {
      improvements.push({
        title: 'Too Many Failure Patterns',
        priority: 'MEDIUM',
        issue: `${patternCount} different failure patterns detected`,
        action: 'Consolidate error handling and add validation',
        expectedImpact: 'Reduce failure patterns by 50%'
      });
    }
    
    // Based on partial successes
    const partialRate = parseFloat(metrics.partialSuccessRate);
    if (partialRate > 20) {
      improvements.push({
        title: 'High Partial Success Rate',
        priority: 'MEDIUM',
        issue: `${metrics.partialSuccessRate} of commands partially succeed`,
        action: 'Improve tool dependency management',
        expectedImpact: 'Convert partial successes to full successes'
      });
    }
    
    // Based on duration
    const avgDuration = parseInt(metrics.averageDuration);
    if (avgDuration > 5000) {
      improvements.push({
        title: 'Performance Issue',
        priority: 'LOW',
        issue: `Average execution time is ${metrics.averageDuration}`,
        action: 'Optimize tool execution and reduce redundant calls',
        expectedImpact: 'Reduce execution time by 30%'
      });
    }
    
    return improvements;
  }

  /**
   * Track Loop Workstation track generation
   * Provides specialized tracking for Loop Workstation MIDI generation flow
   */
  trackLoopWorkstationGeneration(data) {
    const tracked = {
      id: `loop-gen-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      source: 'loop-track',
      type: 'midi_generation',
      timestamp: new Date().toISOString(),
      trackInfo: {
        trackId: data.trackId,
        trackIndex: data.trackIndex,
        trackName: data.trackName,
        prompt: data.prompt,
        role: data.role
      },
      musicalContext: {
        key: data.key,
        chordProgression: data.chordProgression,
        tempo: data.tempo,
        bars: data.bars,
        timeSignature: data.timeSignature
      },
      generationFlow: {
        steps: data.steps || [],
        llmPrompt: data.llmPrompt,
        llmResponse: data.llmResponse,
        midiGenerated: data.midiGenerated,
        engineUpdated: data.engineUpdated
      },
      timing: {
        startTime: data.startTime,
        endTime: data.endTime,
        duration: data.endTime ? data.endTime - data.startTime : null,
        llmDuration: data.llmDuration,
        engineUpdateDuration: data.engineUpdateDuration
      },
      error: data.error || null,
      success: data.success || false
    };

    // Add prefix for easy grep filtering
    console.log(`[LOOP-TRACK] Generation tracked for track ${tracked.trackInfo.trackName}:`, {
      prompt: tracked.trackInfo.prompt,
      key: tracked.musicalContext.key,
      chords: tracked.musicalContext.chordProgression,
      success: tracked.success,
      duration: tracked.timing.duration
    });

    this.conversations.push(tracked);
    this.saveSession();

    return tracked;
  }

  /**
   * Track Loop Workstation chord progression changes
   */
  trackChordProgressionChange(data) {
    const tracked = {
      id: `chord-change-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      source: 'loop-track',
      type: 'chord_progression_change',
      timestamp: new Date().toISOString(),
      oldProgression: data.oldProgression,
      newProgression: data.newProgression,
      oldKey: data.oldKey,
      newKey: data.newKey,
      trigger: data.trigger || 'manual_refresh',
      affectedTracks: data.affectedTracks || []
    };

    console.log(`[LOOP-TRACK] Chord progression changed:`, {
      from: tracked.oldProgression,
      to: tracked.newProgression,
      key: tracked.newKey
    });

    this.conversations.push(tracked);
    this.saveSession();

    return tracked;
  }

  /**
   * Track a single step in the Loop Workstation flow
   */
  trackLoopWorkstationStep(data) {
    const tracked = {
      id: `loop-step-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      source: 'loop-track',
      type: 'flow_step',
      timestamp: new Date().toISOString(),
      stepName: data.stepName,
      trackId: data.trackId,
      method: data.method,
      params: data.params,
      result: data.result,
      duration: data.duration,
      error: data.error || null
    };

    // Use clear prefix for filtering
    console.log(`[LOOP-TRACK-STEP] ${tracked.stepName}:`, {
      method: tracked.method,
      params: tracked.params,
      success: !tracked.error
    });

    this.conversations.push(tracked);
    this.saveSession();

    return tracked;
  }

  /**
   * Save session data
   */
  saveSession() {
    const sessionData = {
      sessionName: this.sessionName,
      timestamp: this.timestamp,
      conversations: this.conversations
    };

    fs.writeFileSync(this.sessionFile, JSON.stringify(sessionData, null, 2));
  }

  /**
   * Save full report
   */
  saveFullReport() {
    const reportFile = path.join(
      this.trackingDir,
      `report-${this.sessionName}-${Date.now()}.json`
    );
    
    const report = {
      sessionName: this.sessionName,
      timestamp: this.timestamp,
      metrics: this.calculateComprehensiveMetrics(),
      conversations: this.conversations,
      failurePatterns: this.failurePatterns,
      improvementSuggestions: this.generateImprovements(this.calculateComprehensiveMetrics())
    };
    
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
    console.log(`Full report saved to: ${reportFile}`);
    
    return reportFile;
  }
}

// For backwards compatibility, also export as EnhancedConversationTracker
class EnhancedConversationTracker extends ConversationTracker {
  constructor(sessionName = 'enhanced-test', options = {}) {
    super(sessionName, { ...options, enableStateValidation: true });
  }
}

module.exports = { ConversationTracker, EnhancedConversationTracker };