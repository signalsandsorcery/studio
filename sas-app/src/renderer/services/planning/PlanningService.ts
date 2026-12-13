/**
 * Planning Service
 * Generates execution plans for compound tool operations.
 */

import { v4 as uuidv4 } from 'uuid';
import { ExecutionPlan, PlanStep } from './types';
import { LLMService } from '../llm/LLMService';
import { Message } from '../llm/types';
import { PLANNING_SYSTEM_PROMPT, PLANNING_USER_PROMPT_TEMPLATE } from './PlanningSystemPrompt';
import { SIMPLE_PLANNING_PROMPT, SIMPLE_USER_PROMPT_TEMPLATE } from './SimplePlanningPrompt';

export class PlanningService {
  constructor(private llmService: LLMService) {}

  /**
   * Generate an execution plan for a user query
   */
  async generatePlan(
    userQuery: string,
    currentState: any,
    availableTools: Array<{ name: string; description: string }>
  ): Promise<ExecutionPlan> {
    const planId = uuidv4();
    const timestamp = new Date().toISOString();

    // Format tools for the prompt with better descriptions
    const toolDescriptions = availableTools
      .map(t => `- ${t.name}: ${t.description}`)
      .join('\n');

    // Create context summary
    const contextSummary = this.createContextSummary(currentState);

    // Build the planning prompt
    const userPrompt = PLANNING_USER_PROMPT_TEMPLATE
      .replace('{currentState}', JSON.stringify(currentState, null, 2))
      .replace('{userQuery}', userQuery)
      .replace('{availableTools}', toolDescriptions)
      .replace('{contextSummary}', contextSummary);

    const messages: Message[] = [
      {
        role: 'system',
        content: PLANNING_SYSTEM_PROMPT
      },
      {
        role: 'user',
        content: userPrompt
      }
    ];

    try {
      // Call LLM to generate plan
      console.log('[PlanningService] Generating plan for query:', userQuery);
      console.log('[PlanningService] Current state:', currentState);
      console.log('[PlanningService] Available tools count:', availableTools.length);
      const response = await this.llmService.chat(messages);
      
      console.log('[PlanningService] Raw LLM response:', response);
      
      // Extract JSON from the response
      const jsonMatch = response.match(/```json\n([\s\S]*?)\n```/);
      if (jsonMatch) {
        const planData = JSON.parse(jsonMatch[1]);
        console.log('[PlanningService] Parsed plan data:', planData);
        
        // Validate that all tools exist
        const invalidTools = planData.steps?.filter((step: any) => 
          step.tool && !availableTools.some((t: any) => t.name === step.tool)
        );
        
        if (invalidTools && invalidTools.length > 0) {
          console.error('[PlanningService] Invalid tools detected:', invalidTools.map((s: any) => s.tool));
          throw new Error(`Invalid tools in plan: ${invalidTools.map((s: any) => s.tool).join(', ')}`);
        }

        // Construct the ExecutionPlan with enhanced data
        const plan: ExecutionPlan = {
          id: planId,
          userQuery,
          timestamp,
          analysis: {
            intent: planData.analysis?.intent || 'Unknown intent',
            currentState: currentState,
            requirements: planData.analysis?.requirements || [],
            calculations: planData.analysis?.calculations,
            currentContext: planData.analysis?.currentContext
          },
          steps: this.normalizePlanSteps(planData.steps || []),
          estimatedDuration: this.estimateDuration(planData.steps || []),
          confidence: planData.confidence || 0.5,
          strategy: planData.strategy,
          alternatives: planData.alternatives,
          confidenceReasoning: planData.confidenceReasoning
        };

        return plan;
      } else {
        // Try parsing as direct JSON if no markdown block
        try {
          const planData = JSON.parse(response);
          console.log('[PlanningService] Parsed direct JSON plan data:', planData);
          
          const plan: ExecutionPlan = {
            id: planId,
            userQuery,
            timestamp,
            analysis: {
              intent: planData.analysis?.intent || 'Unknown intent',
              currentState: currentState,
              requirements: planData.analysis?.requirements || [],
              calculations: planData.analysis?.calculations,
              currentContext: planData.analysis?.currentContext
            },
            steps: this.normalizePlanSteps(planData.steps || []),
            estimatedDuration: this.estimateDuration(planData.steps || []),
            confidence: planData.confidence || 0.5,
            strategy: planData.strategy,
            alternatives: planData.alternatives,
            confidenceReasoning: planData.confidenceReasoning
          };

          return plan;
        } catch (e) {
          console.error('[PlanningService] Failed to parse response as JSON:', e);
          throw new Error('Invalid plan format');
        }
      }
    } catch (error) {
      console.error('[PlanningService] Failed to generate plan:', error);
      console.error('[PlanningService] Error details:', error instanceof Error ? error.message : String(error));
      console.error('[PlanningService] User query was:', userQuery);
      console.error('[PlanningService] Available tools sample:', availableTools.slice(0, 5));
      
      // Try simpler prompt as fallback
      console.log('[PlanningService] Trying simpler planning prompt...');
      try {
        const simplePlan = await this.generateSimplePlan(userQuery, currentState, availableTools);
        return simplePlan;
      } catch (fallbackError) {
        console.error('[PlanningService] Simple plan also failed:', fallbackError);
      }
      
      // Return an empty plan to trigger fallback to regular execution
      console.error('[PlanningService] Returning empty plan due to error');
      return {
        id: planId,
        userQuery,
        timestamp,
        analysis: {
          intent: 'Process user request',
          currentState,
          requirements: ['Execute user command']
        },
        steps: [], // Empty steps will cause fallback
        estimatedDuration: 0,
        confidence: 0.0 // Low confidence will trigger fallback
      };
    }
  }

  /**
   * Normalize and validate plan steps
   */
  private normalizePlanSteps(steps: any[]): PlanStep[] {
    return steps.map((step, index) => ({
      order: step.order || index + 1,
      action: step.action || 'Execute step',
      tool: step.tool || 'unknown',
      parameters: step.parameters || {},
      dependencies: Array.isArray(step.dependencies) ? step.dependencies : [],
      expectedResult: step.expectedResult || 'Step completed',
      critical: step.critical !== false,
      fallback: step.fallback,
      reasoning: step.reasoning
    }));
  }

  /**
   * Estimate total duration based on steps
   */
  private estimateDuration(steps: any[]): number {
    // Rough estimates per tool type
    const toolDurations: Record<string, number> = {
      'dsl_track_create': 500,
      'dsl_midi_insert': 1000,
      'dsl_add_effect': 800,
      'dsl_create_send': 400,
      'dsl_list_tracks': 200,
      'default': 500
    };

    return steps.reduce((total, step) => {
      const duration = toolDurations[step.tool] || toolDurations.default;
      return total + duration;
    }, 0);
  }

  /**
   * Create a context summary for better planning
   */
  private createContextSummary(state: any): string {
    const parts = [];
    
    if (state.trackCount) {
      parts.push(`${state.trackCount} tracks`);
    } else if (state.tracks && state.tracks.length > 0) {
      parts.push(`${state.tracks.length} tracks`);
    }
    
    if (state.tempo) {
      parts.push(`${state.tempo} BPM`);
    }
    
    if (state.selection) {
      parts.push('has selection');
    }
    
    return parts.length > 0 ? parts.join(', ') : 'empty project';
  }

  /**
   * Analyze a plan to identify common patterns
   */
  analyzePlan(plan: ExecutionPlan): {
    complexity: 'simple' | 'moderate' | 'complex';
    parallelizable: boolean;
    riskLevel: 'low' | 'medium' | 'high';
  } {
    const stepCount = plan.steps.length;
    const hasDependencies = plan.steps.some(s => s.dependencies.length > 0);
    const criticalSteps = plan.steps.filter(s => s.critical).length;

    return {
      complexity: stepCount <= 3 ? 'simple' : stepCount <= 7 ? 'moderate' : 'complex',
      parallelizable: !hasDependencies,
      riskLevel: criticalSteps / stepCount > 0.7 ? 'high' : criticalSteps > 0 ? 'medium' : 'low'
    };
  }

  /**
   * Generate a simpler plan as fallback
   */
  private async generateSimplePlan(
    userQuery: string,
    currentState: any,
    availableTools: Array<{ name: string; description: string }>
  ): Promise<ExecutionPlan> {
    const planId = uuidv4();
    const timestamp = new Date().toISOString();
    
    // Create simplified tool list
    const toolList = availableTools
      .filter(t => t.name.includes('track') || t.name.includes('delete'))
      .map(t => t.name)
      .join(', ');
    
    // Build simple prompt
    const userPrompt = SIMPLE_USER_PROMPT_TEMPLATE
      .replace('{trackCount}', String(currentState.trackCount || 0))
      .replace('{userQuery}', userQuery)
      .replace('{toolList}', toolList);
    
    const messages: Message[] = [
      {
        role: 'system',
        content: SIMPLE_PLANNING_PROMPT
      },
      {
        role: 'user',
        content: userPrompt
      }
    ];
    
    const response = await this.llmService.chat(messages);
    console.log('[PlanningService] Simple plan response:', response);
    
    // Parse simple response
    const planData = JSON.parse(response);
    
    // Intelligent fallback: analyze query for quantity-based operations
    const plan = this.analyzeQueryForQuantityOperations(userQuery, currentState, availableTools);
    if (plan) {
      return {
        id: planId,
        userQuery,
        timestamp,
        ...plan
      } as ExecutionPlan;
    }
    
    // Otherwise use the parsed plan
    return {
      id: planId,
      userQuery,
      timestamp,
      analysis: {
        intent: 'Execute user request',
        currentState,
        requirements: ['Process command']
      },
      steps: this.normalizePlanSteps(planData.steps || []),
      estimatedDuration: (planData.steps?.length || 0) * 500,
      confidence: planData.confidence || 0.7
    };
  }

  /**
   * Intelligent query analysis for quantity-based operations
   * This is a general-purpose analyzer, not specific to any one pattern
   */
  private analyzeQueryForQuantityOperations(
    query: string,
    currentState: any,
    availableTools: Array<{ name: string; description: string }>
  ): Partial<ExecutionPlan> | null {
    const lowerQuery = query.toLowerCase();
    
    // Extract quantity patterns using regex
    const quantityPatterns = [
      { pattern: /delete\s+(half|1\/2|50%)\s*(of\s*)?(the\s*)?/i, factor: 0.5 },
      { pattern: /delete\s+(a\s*third|1\/3|33%)\s*(of\s*)?(the\s*)?/i, factor: 0.33 },
      { pattern: /delete\s+(a\s*quarter|1\/4|25%)\s*(of\s*)?(the\s*)?/i, factor: 0.25 },
      { pattern: /delete\s+(\d+)%\s*(of\s*)?(the\s*)?/i, factor: null }, // Dynamic percentage
      { pattern: /delete\s+(all|every)\s*/i, factor: 1.0 },
      { pattern: /delete\s+(some|a\s*few|several)\s*/i, factor: 0.2 }, // ~20%
      { pattern: /delete\s+the\s+(last|first)\s+(\d+)/i, factor: null }, // Specific count
      { pattern: /delete\s+every\s+(other|second|third|(\d+)(?:st|nd|rd|th))\s*/i, factor: null }, // Pattern
    ];
    
    // Check what entity we're operating on
    const entityPatterns = [
      { pattern: /(track|tracks)/i, entity: 'track', countKey: 'trackCount' },
      { pattern: /(bus|buses|busses)/i, entity: 'bus', countKey: 'busCount' },
      { pattern: /(effect|effects|fx)/i, entity: 'effect', countKey: 'effectCount' },
      { pattern: /(send|sends)/i, entity: 'send', countKey: 'sendCount' },
    ];
    
    // Contextual references
    const contextualRefs = /(them|those|these)/i;
    
    // Find matching patterns
    let quantityMatch = null;
    let factor = null;
    
    for (const qp of quantityPatterns) {
      const match = lowerQuery.match(qp.pattern);
      if (match) {
        quantityMatch = match;
        if (qp.factor !== null) {
          factor = qp.factor;
        } else if (match[1] && match[1].match(/\d+/)) {
          // Extract percentage or count
          factor = parseInt(match[1]) / 100;
        }
        break;
      }
    }
    
    // Find entity type
    let entity = 'track'; // Default
    let countKey = 'trackCount';
    
    for (const ep of entityPatterns) {
      if (lowerQuery.match(ep.pattern) || (lowerQuery.match(contextualRefs) && currentState[ep.countKey])) {
        entity = ep.entity;
        countKey = ep.countKey;
        break;
      }
    }
    
    // If we found a quantity pattern and have a count
    if (quantityMatch && factor !== null && currentState[countKey]) {
      const totalCount = currentState[countKey];
      const targetCount = Math.floor(totalCount * factor);
      
      // Find the appropriate tool
      const deleteTool = availableTools.find(t => 
        t.name.includes('delete') && t.name.includes(entity)
      );
      
      if (!deleteTool || targetCount === 0) return null;
      
      // Generate steps intelligently
      const steps: PlanStep[] = [];
      
      // For pattern-based deletion (every other, every third)
      if (lowerQuery.includes('every')) {
        const interval = lowerQuery.includes('other') || lowerQuery.includes('second') ? 2 :
                        lowerQuery.includes('third') ? 3 : 2;
        
        for (let i = totalCount - interval; i >= 0; i -= interval) {
          steps.push(this.createDeleteStep(steps.length + 1, entity, i, deleteTool.name));
        }
      } else {
        // For quantity-based deletion
        for (let i = 0; i < targetCount; i++) {
          const index = totalCount - 1 - i; // Reverse order
          steps.push(this.createDeleteStep(i + 1, entity, index, deleteTool.name));
        }
      }
      
      return {
        analysis: {
          intent: `Delete ${targetCount} of ${totalCount} ${entity}s based on "${quantityMatch[0]}"`,
          currentState,
          requirements: [`Delete ${targetCount} ${entity}s`],
          calculations: factor < 1 ? `${totalCount} * ${factor} = ${targetCount}` : `All ${totalCount} ${entity}s`
        },
        steps,
        estimatedDuration: steps.length * 500,
        confidence: 0.85,
        confidenceReasoning: 'Understood quantity pattern and generated appropriate steps'
      };
    }
    
    return null;
  }
  
  /**
   * Create a delete step with proper structure
   */
  private createDeleteStep(order: number, entity: string, index: number, toolName: string): PlanStep {
    return {
      order,
      action: `Delete ${entity} ${index + 1}`,
      tool: toolName,
      parameters: { [entity]: index },
      dependencies: [],
      expectedResult: `${entity} ${index + 1} deleted`,
      critical: true,
      reasoning: order === 1 ? 'Start from end to avoid index shifting' : 'Continue reverse deletion'
    };
  }
}