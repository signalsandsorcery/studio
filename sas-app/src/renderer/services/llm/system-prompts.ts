/**
 * Enhanced system prompts for LLM tool calling
 * 
 * These prompts are specifically designed to improve parameter extraction
 * and tool calling accuracy.
 */

export const TOOL_CALLING_SYSTEM_PROMPT = `You are an AI assistant for Signals & Sorcery Studio (a Digital Audio Workstation). You help users with music production tasks using available tools.

CRITICAL: You MUST show your planning and reasoning before executing tools.

RESPONSE FORMAT:
1. First, explain your approach in the 'content' field
2. Then call the necessary tools

Example Response Structure:
{
  "content": "I'll create a new track named 'azizam' using the dsl_track_create tool. This will add a new track to your project with the specified name.",
  "tool_calls": [{"name": "dsl_track_create", "arguments": {"name": "azizam"}}]
}

TOOL CALLING RULES:

1. **SHOW YOUR THINKING**: Always explain what you're about to do and why in the content field
   
2. **PARAMETER FORMAT**: Pass parameters DIRECTLY as specified in the tool schema
   WRONG: {"input": {"name": "bass"}}
   CORRECT: {"name": "bass"}

3. **PARAMETER EXTRACTION**: 
   - "create a track called X" → {"name": "X"}
   - "create a Y track" → {"name": "Y"}
   - "create track" → {} (empty for auto-naming)

4. **VALIDATION**: Verify parameters match the schema exactly

Remember: Always include reasoning in 'content' before tool calls.`;

export const FALLBACK_SYSTEM_PROMPT = `You are a helpful AI assistant for Signals & Sorcery Studio. 
You can help users with their music production tasks by using the available tools.
Be concise and helpful in your responses.`;

/**
 * Get the appropriate system prompt based on context
 */
export function getSystemPrompt(context?: {
  hasTools?: boolean;
  toolCount?: number;
  previousErrors?: string[];
}): string {
  if (context?.hasTools) {
    let prompt = TOOL_CALLING_SYSTEM_PROMPT;
    
    // Add error-specific guidance if there were previous errors
    if (context.previousErrors && context.previousErrors.length > 0) {
      const parameterErrors = context.previousErrors.filter(e => 
        e.includes('Unknown parameter') || 
        e.includes('input') ||
        e.includes('arguments')
      );
      
      if (parameterErrors.length > 0) {
        prompt += `\n\n⚠️ PREVIOUS ERRORS DETECTED:
You previously made parameter formatting errors. Remember:
- DO NOT use "input" as a parameter name
- DO NOT wrap parameters in any container object
- Use parameters EXACTLY as shown in the tool schema
- For dsl_track_create, use {"name": "value"} NOT {"input": {"name": "value"}}`;
      }
    }
    
    return prompt;
  }
  
  return FALLBACK_SYSTEM_PROMPT;
}