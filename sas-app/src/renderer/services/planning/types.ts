// Planning system types

export interface ExecutionPlan {
  id: string;
  userQuery: string;
  timestamp: string;
  analysis: {
    intent: string;           // What the user wants to achieve
    currentState: any;        // Current project state (flexible structure)
    requirements: string[];   // What needs to be done
    calculations?: string;    // Any calculations performed
    currentContext?: string;  // Summary of current context
  };
  steps: PlanStep[];
  estimatedDuration: number;
  confidence: number;
  strategy?: {
    approach: string;
    toolSelection: string;
    optimization: string;
  };
  alternatives?: {
    fallbackStrategy: string;
    limitations: string;
  };
  confidenceReasoning?: string;
}

export interface PlanStep {
  order: number;
  action: string;             // Human-readable action
  tool: string;               // Tool to use
  parameters: any;            // Tool parameters
  dependencies: number[];     // Step indices this depends on
  expectedResult: string;     // What should happen
  critical?: boolean;         // Whether failure should abort the plan
  fallback?: PlanStep;        // Alternative if this fails
  reasoning?: string;         // Why this step is necessary
}

export interface PlanExecutionResult {
  planId: string;
  timestamp: string;
  results: StepResult[];
  summary: {
    total: number;
    successful: number;
    failed: number;
  };
}

export interface StepResult {
  step: PlanStep;
  success: boolean;
  result?: any;
  error?: string;
  executionTime: number;
}