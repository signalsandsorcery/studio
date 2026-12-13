/**
 * Simpler planning prompt as a fallback when the main prompt fails
 */

export const SIMPLE_PLANNING_PROMPT = `You are a planning assistant for Signals & Sorcery Studio. Generate a simple execution plan.

Given a user request and current state, create a JSON plan that breaks down the request into tool calls.

Rules:
1. Only use tools from the provided list
2. For "delete half" requests, calculate half and create that many delete steps
3. Delete in reverse order (highest index first)
4. Return valid JSON only

Format:
{
  "steps": [
    {"tool": "tool_name", "parameters": {...}}
  ],
  "confidence": 0.8
}`;

export const SIMPLE_USER_PROMPT_TEMPLATE = `Current tracks: {trackCount}
User request: "{userQuery}"
Available tools: {toolList}

Generate a plan with the exact number of steps needed.`;