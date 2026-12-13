/**
 * Analyzes conversation success based on multiple criteria
 * Fixes false negatives where operations succeed but are marked as failed
 */

export class ConversationSuccessAnalyzer {
  /**
   * Determine if a conversation was successful
   */
  static analyzeSuccess(conversation: any): {
    success: boolean;
    confidence: number;
    reasons: string[];
  } {
    const reasons: string[] = [];
    let successIndicators = 0;
    let failureIndicators = 0;

    // Check for successful tool execution
    const toolExecutions = conversation.steps?.filter((s: any) => s.type === 'tool_execution') || [];
    const successfulTools = toolExecutions.filter((t: any) => {
      const response = t.results?.[0]?.response;
      if (!response) return false;
      
      // Parse the response if it's JSON
      if (response.content?.[0]?.text) {
        try {
          const data = JSON.parse(response.content[0].text);
          return data.success === true;
        } catch {
          // Not JSON, check for error flag
          return !response.isError;
        }
      }
      return !response.isError;
    });

    if (successfulTools.length > 0) {
      successIndicators += successfulTools.length;
      reasons.push(`${successfulTools.length} tool(s) executed successfully`);
    }

    // Check for validation success
    const validations = conversation.steps?.filter((s: any) => s.type === 'validation') || [];
    const validTools = validations.filter((v: any) => 
      v.results?.some((r: any) => r.valid === true)
    );

    if (validTools.length > 0) {
      successIndicators++;
      reasons.push('Tool validation passed');
    }

    // Check for errors
    const errorSteps = conversation.steps?.filter((s: any) => 
      s.type === 'error' || s.type === 'validation_error'
    ) || [];
    
    if (errorSteps.length > 0) {
      failureIndicators += errorSteps.length;
      reasons.push(`${errorSteps.length} error(s) occurred`);
    }

    // Check for retries (indicates problems but recovery)
    const retries = conversation.steps?.filter((s: any) => 
      s.type === 'validation_retry'
    ) || [];
    
    if (retries.length > 0) {
      failureIndicators++;
      reasons.push(`Required ${retries.length} retry attempts`);
    }

    // Calculate success
    const success = successIndicators > failureIndicators;
    const confidence = successIndicators / (successIndicators + failureIndicators + 1);

    return {
      success,
      confidence,
      reasons
    };
  }

  /**
   * Check if a specific operation succeeded
   */
  static checkOperationSuccess(operation: string, conversation: any): boolean {
    const toolExecutions = conversation.steps?.filter((s: any) => s.type === 'tool_execution') || [];
    
    for (const execution of toolExecutions) {
      const response = execution.results?.[0]?.response;
      if (!response?.content?.[0]?.text) continue;
      
      try {
        const data = JSON.parse(response.content[0].text);
        
        // Check if this is the operation we're looking for
        if (data.action === operation || data.message?.toLowerCase().includes(operation.toLowerCase())) {
          return data.success === true;
        }
      } catch {
        // Not JSON response
      }
    }
    
    return false;
  }

  /**
   * Analyze state changes to determine success
   */
  static analyzeStateChange(preState: any, postState: any): {
    changed: boolean;
    changes: string[];
  } {
    const changes: string[] = [];
    
    // Track count changes
    if (preState?.tracks?.length !== postState?.tracks?.length) {
      const diff = (postState?.tracks?.length || 0) - (preState?.tracks?.length || 0);
      changes.push(`Track count changed by ${diff}`);
    }

    // Track name changes
    const preNames = new Set(preState?.tracks?.map((t: any) => t.name) || []);
    const postNames = new Set(postState?.tracks?.map((t: any) => t.name) || []);
    
    const added = [...postNames].filter(n => !preNames.has(n));
    const removed = [...preNames].filter(n => !postNames.has(n));
    
    if (added.length > 0) {
      changes.push(`Added tracks: ${added.join(', ')}`);
    }
    if (removed.length > 0) {
      changes.push(`Removed tracks: ${removed.join(', ')}`);
    }

    // Item count changes
    if (preState?.items?.length !== postState?.items?.length) {
      const diff = (postState?.items?.length || 0) - (preState?.items?.length || 0);
      changes.push(`Item count changed by ${diff}`);
    }

    // Effect count changes
    if (preState?.effects?.length !== postState?.effects?.length) {
      const diff = (postState?.effects?.length || 0) - (preState?.effects?.length || 0);
      changes.push(`Effect count changed by ${diff}`);
    }

    return {
      changed: changes.length > 0,
      changes
    };
  }
}

export default ConversationSuccessAnalyzer;