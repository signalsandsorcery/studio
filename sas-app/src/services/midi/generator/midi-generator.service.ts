/**
 * MIDI Generator Service
 * Interfaces with LLM to generate MIDI clips
 */

import {
  ClipSpec,
  validateClipSpec,
  getValidationErrors,
  Role,
  Key,
  Mode
} from '../schemas/clip-spec.schema';
import { MidiProcessor, ProcessingOptions } from '../post-processing/midi-processor';
import { MusicTheory } from '../theory/music-theory';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { GEMINI_MODELS } from '../../../shared/config/llm-models';

export interface GenerationRequest {
  role: Role | string;
  key?: Key;
  mode?: Mode;
  bars?: number;
  density?: number;
  register?: [number, number];
  swing?: number;
  quantizeGrid?: string;
  humanize?: number;
  allowNondiatonic?: boolean;
  style?: string; // Additional style hints
  context?: string; // Musical context (e.g., "uplifting", "dark", "jazzy")
  /** Scene meter "N/D" (Migration 078). Absent/'4/4' → legacy 4/4 prompt math. */
  timeSignature?: string;
}

export interface GenerationResult {
  success: boolean;
  spec?: ClipSpec;
  plan?: string;
  errors?: string[];
  repairAttempts?: number;
}

export class MidiGeneratorService {
  private llmAnalyzer?: (prompt: any) => Promise<any>;
  private maxRepairAttempts = 3;

  constructor(llmAnalyzer?: (prompt: any) => Promise<any>) {
    this.llmAnalyzer = llmAnalyzer;
  }

  /**
   * Generate a MIDI clip based on request
   */
  async generateClip(request: GenerationRequest): Promise<GenerationResult> {
    if (!this.llmAnalyzer) {
      return {
        success: false,
        errors: ['LLM analyzer not available']
      };
    }

    // Build the generation prompt
    const prompt = this.buildPrompt(request);

    try {
      // Call LLM for generation
      const response = await this.llmAnalyzer(prompt);
      
      // Parse and validate response
      const result = await this.parseAndValidateResponse(response, request);
      
      if (result.success && result.spec) {
        // Apply post-processing
        result.spec = this.applyPostProcessing(result.spec, request);
      }
      
      return result;
    } catch (error) {
      return {
        success: false,
        errors: [`Generation failed: ${error}`]
      };
    }
  }

  /**
   * Build LLM prompt for MIDI generation
   */
  private buildPrompt(request: GenerationRequest): any {
    // Set defaults
    const role = request.role || 'lead';
    const key = request.key || 'C';
    const mode = request.mode || 'major';
    const bars = request.bars || 4;
    const density = request.density || MusicTheory.getSuggestedDensity(role);
    const register = request.register || MusicTheory.getSuggestedRegister(role);
    const quantizeGrid = request.quantizeGrid || '1/16';
    const swing = request.swing || 0;
    const humanize = request.humanize || 10;

    // Meter-aware bar arithmetic (Migration 078): fractional-safe for odd
    // /8 meters (7/8 → 3.5 qn per bar); absent/unparseable → 4/4.
    const meter = tryParseTimeSignature(request.timeSignature ?? '');
    const qnPerBar = meter?.quarterNotesPerBar ?? 4;
    const totalQN = bars * qnPerBar;
    const systemPrompt = `You are a MIDI Clip Designer.
Think through the part's role, register, groove, motivic development over ${bars} bars, and diatonic voice-leading in ${key} ${mode}.

CRITICAL INSTRUCTIONS:
1. First, output your musical plan in 4-6 bullet points
2. Then output ONLY a JSON object matching the ClipSpec schema
3. Time values must be in quarter notes (QN), NOT seconds
4. Ensure no overlapping notes on the same channel
5. Keep pitches within the register [${register[0]}, ${register[1]}]
6. Target density level ${density} (1=sparse, 5=busy)
7. Use rhythmically appropriate subdivisions: straight (8th=0.5, 16th=0.25), triplet (triplet 8th=0.333, triplet 16th=0.167), dotted (dotted 8th=0.75), or any musically sensible value
8. ${request.allowNondiatonic ? 'Non-diatonic notes are allowed' : 'Stay strictly within the scale'}

BAR-LENGTH BOUNDARY RULES:
- Total clip: ${totalQN} qn (${bars} bars × ${qnPerBar} qn). Every note: start_qn >= 0, start_qn < ${totalQN}, start_qn + dur_qn <= ${totalQN}.

The JSON must follow this exact structure:
{
  "meta": {
    "role": "${role}",
    "key": "${key}",
    "mode": "${mode}",
    "bars": ${bars},
    "time_signature": "from_project",
    "swing": ${swing},
    "seed": <optional number>
  },
  "constraints": {
    "register": [${register[0]}, ${register[1]}],
    "density": ${density},
    "allow_nondiatonic": ${request.allowNondiatonic || false},
    "quantize_grid": "${quantizeGrid}",
    "humanize": ${humanize}
  },
  "notes": [
    {
      "start_qn": <number>,
      "dur_qn": <positive number>,
      "pitch": <0-127>,
      "vel": <1-127>,
      "chan": <0-15, default 0>
    }
  ]
}`;

    const userPrompt = `Generate a ${bars}-bar ${role} part in ${key} ${mode}.
${request.context ? `Style/Context: ${request.context}` : ''}
${request.style ? `Additional style hints: ${request.style}` : ''}

Requirements:
- Role: ${role} (musical function)
- Key: ${key} ${mode}
- Length: ${bars} bars
- Register: MIDI pitches ${register[0]}-${register[1]}
- Density: ${density}/5
- Quantization: ${quantizeGrid} grid
- Swing: ${swing}%
- Humanization: ${humanize}%

Generate a musically coherent clip that:
1. Fits the ${role} role appropriately
2. Uses proper voice leading
3. Has clear motivic development
4. Respects the density level
5. Stays within the register

Output your plan, then the JSON spec.`;

    return {
      system: systemPrompt,
      user: userPrompt
    };
  }

  /**
   * Parse and validate LLM response
   */
  private async parseAndValidateResponse(
    response: any, 
    request: GenerationRequest
  ): Promise<GenerationResult> {
    let responseText = '';
    
    // Handle different response formats
    if (typeof response === 'string') {
      responseText = response;
    } else if (response.content) {
      responseText = response.content;
    } else if (response.text) {
      responseText = response.text;
    } else {
      return {
        success: false,
        errors: ['Invalid response format from LLM']
      };
    }

    // Extract plan and JSON
    const { plan, json } = this.extractPlanAndJson(responseText);

    if (!json) {
      return {
        success: false,
        plan,
        errors: ['No valid JSON found in response']
      };
    }

    // Validate the spec
    const validation = validateClipSpec(json);
    
    if (!validation.valid) {
      // Try to repair
      const repaired = await this.repairSpec(json, validation.errors!, request);
      return {
        ...repaired,
        plan
      };
    }

    return {
      success: true,
      spec: validation.data,
      plan
    };
  }

  /**
   * Extract plan and JSON from LLM response
   */
  private extractPlanAndJson(text: string): { plan?: string; json?: any } {
    // Find the plan (bullet points)
    const planMatch = text.match(/(?:plan|approach|strategy)[\s\S]*?(?=\{)/i);
    const plan = planMatch ? planMatch[0].trim() : undefined;

    // Find JSON object
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { plan };
    }

    try {
      const json = JSON.parse(jsonMatch[0]);
      return { plan, json };
    } catch (error) {
      // Try to clean and parse again
      const cleaned = jsonMatch[0]
        .replace(/,\s*}/, '}') // Remove trailing commas
        .replace(/,\s*]/, ']')
        .replace(/'/g, '"'); // Replace single quotes

      try {
        const json = JSON.parse(cleaned);
        return { plan, json };
      } catch {
        return { plan };
      }
    }
  }

  /**
   * Attempt to repair invalid spec
   */
  private async repairSpec(
    spec: any, 
    errors: any,
    request: GenerationRequest,
    attempt: number = 1
  ): Promise<GenerationResult> {
    if (!this.llmAnalyzer || attempt > this.maxRepairAttempts) {
      return {
        success: false,
        errors: getValidationErrors(errors),
        repairAttempts: attempt - 1
      };
    }

    const errorMessages = getValidationErrors(errors);
    
    const repairPrompt = {
      system: 'You are a MIDI spec repair assistant. Fix the validation errors in the JSON.',
      user: `The following MIDI spec has validation errors:

${JSON.stringify(spec, null, 2)}

Errors:
${errorMessages.join('\n')}

Please output ONLY the corrected JSON, ensuring all errors are fixed.
Requirements from original request:
- Role: ${request.role}
- Key: ${request.key}
- Mode: ${request.mode}
- Bars: ${request.bars}
- Register: ${request.register}

Output only valid JSON, no other text.`
    };

    try {
      const response = await this.llmAnalyzer(repairPrompt);
      const result = await this.parseAndValidateResponse(response, request);
      
      if (!result.success) {
        // Recursive repair attempt
        return this.repairSpec(spec, errors, request, attempt + 1);
      }
      
      result.repairAttempts = attempt;
      return result;
    } catch (error) {
      return {
        success: false,
        errors: [`Repair failed: ${error}`],
        repairAttempts: attempt
      };
    }
  }

  /**
   * Apply post-processing to generated spec
   */
  private applyPostProcessing(
    spec: ClipSpec, 
    request: GenerationRequest
  ): ClipSpec {
    const options: ProcessingOptions = {
      quantize: true,
      quantizeGrid: spec.constraints.quantize_grid,
      swing: spec.meta.swing,
      humanize: spec.constraints.humanize,
      enforceScale: !spec.constraints.allow_nondiatonic,
      clampRegister: !!spec.constraints.register,
      removeOverlaps: true,
      normalizeVelocity: false // Keep LLM's velocity choices
    };

    // Process the spec
    let processed = MidiProcessor.processClipSpec(spec, options);
    
    // Sort notes by time
    processed = MidiProcessor.sortNotes(processed);
    
    // Validate final result (meter-aware density check, Migration 078)
    const validation = MidiProcessor.validate(processed, request.timeSignature);
    if (!validation.valid) {
      console.warn('Post-processed spec has issues:', validation.issues);
    }
    
    // Add generation metadata
    processed.generation_metadata = {
      timestamp: Date.now(),
      model: GEMINI_MODELS.BEST,
      prompt: request.context || request.style || `${request.role} in ${request.key} ${request.mode}`,
      revision: 0
    };
    
    return processed;
  }

  /**
   * Generate a simple algorithmic pattern (fallback when LLM unavailable)
   */
  generateAlgorithmicPattern(request: GenerationRequest): ClipSpec {
    const role = request.role || 'lead';
    const key = request.key || 'C';
    const mode = request.mode || 'major';
    const bars = request.bars || 4;
    const density = request.density || 3;
    const register = request.register || MusicTheory.getSuggestedRegister(role);
    
    // Get scale pitches
    const scalePitches = MusicTheory.getScalePitches(
      key,
      mode,
      Math.floor(register[0] / 12) - 1,
      Math.ceil((register[1] - register[0]) / 12) + 1
    ).filter(p => p >= register[0] && p <= register[1]);
    
    // Generate simple pattern
    const notes = [];
    const notesPerBar = Math.max(1, Math.floor(density * 2));
    const totalNotes = notesPerBar * bars;
    
    for (let i = 0; i < totalNotes; i++) {
      const start_qn = (i / notesPerBar) * 4; // Distribute evenly
      const dur_qn = 0.5; // Eighth notes
      const pitchIndex = Math.floor(Math.random() * scalePitches.length);
      const pitch = scalePitches[pitchIndex];
      const vel = 70 + Math.floor(Math.random() * 30);
      
      notes.push({
        start_qn,
        dur_qn,
        pitch,
        vel,
        chan: 0
      });
    }
    
    return {
      meta: {
        role: role as Role,
        key,
        mode,
        bars,
        time_signature: 'from_project',
        swing: 0
      },
      constraints: {
        register,
        density,
        allow_nondiatonic: false,
        quantize_grid: '1/16',
        humanize: 10
      },
      notes,
      generation_metadata: {
        timestamp: Date.now(),
        model: 'algorithmic',
        revision: 0
      }
    };
  }
}