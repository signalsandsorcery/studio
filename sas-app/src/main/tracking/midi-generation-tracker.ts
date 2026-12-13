/**
 * MIDI Generation Tracker
 *
 * Tracks MIDI generation attempts for conversation logging.
 * Includes LLM responses, validation results, and insertion details.
 */

export interface MidiGenerationLog {
  timestamp: number;
  track: string;
  description: string;
  bars: number;
  key?: string;
  mode?: string;

  // Generation context (concurrent tracks)
  generationContext?: {
    hasConcurrentTracks: boolean;
    concurrentTrackCount: number;
    concurrentTrackRoles?: string[];
  };

  // LLM interaction
  llmAvailable: boolean;
  llmRequest?: {
    prompt: string;
    attempt: number;
    maxAttempts: number;
  };
  llmResponse?: {
    raw: string;
    parsed?: Record<string, unknown>;
    parseError?: string;
  };

  // Validation
  validation?: {
    passed: boolean;
    warnings?: string[];
    errors?: string[];
    repaired?: boolean;
    noteCount?: number;
  };

  // Insertion
  insertion?: {
    method: 'tracktion_engine';
    trackIndex: number;
    trackName?: string;
    notesInserted: number;
    success: boolean;
    error?: string;
  };

  // Final result
  result: {
    success: boolean;
    error?: string;
    plan?: string;
    totalDuration: number;
  };
}

class MidiGenerationTracker {
  private static instance: MidiGenerationTracker;
  private currentGeneration: MidiGenerationLog | null = null;
  private history: MidiGenerationLog[] = [];
  private maxHistory = 100;

  static getInstance(): MidiGenerationTracker {
    if (!MidiGenerationTracker.instance) {
      MidiGenerationTracker.instance = new MidiGenerationTracker();
    }
    return MidiGenerationTracker.instance;
  }

  startGeneration(params: {
    track: string;
    description?: string;
    bars: number;
    key?: string;
    mode?: string;
  }): void {
    this.currentGeneration = {
      timestamp: Date.now(),
      track: params.track,
      description: params.description || 'unknown pattern',
      bars: params.bars,
      key: params.key,
      mode: params.mode,
      llmAvailable: false,
      result: {
        success: false,
        totalDuration: 0
      }
    };
  }

  setLLMAvailable(available: boolean): void {
    if (this.currentGeneration) {
      this.currentGeneration.llmAvailable = available;
    }
  }

  trackGenerationContext(context: {
    concurrentTrackCount: number;
    concurrentTrackRoles: string[];
  }): void {
    if (this.currentGeneration) {
      this.currentGeneration.generationContext = {
        hasConcurrentTracks: context.concurrentTrackCount > 0,
        concurrentTrackCount: context.concurrentTrackCount,
        concurrentTrackRoles: context.concurrentTrackRoles
      };
    }
  }

  trackLLMRequest(prompt: string, attempt: number, maxAttempts: number): void {
    if (this.currentGeneration) {
      this.currentGeneration.llmRequest = {
        prompt: prompt.substring(0, 500),
        attempt,
        maxAttempts
      };
    }
  }

  trackLLMResponse(response: string, parsed?: Record<string, unknown>, parseError?: string): void {
    if (this.currentGeneration) {
      this.currentGeneration.llmResponse = {
        raw: response.substring(0, 1000),
        parsed: parsed ? {
          hasNotes: !!(parsed as Record<string, unknown>).notes,
          noteCount: (Array.isArray((parsed as Record<string, unknown>).notes) ? ((parsed as Record<string, unknown>).notes as unknown[]).length : 0),
          meta: (parsed as Record<string, unknown>).meta
        } as Record<string, unknown> : undefined,
        parseError
      };
    }
  }

  trackValidation(validation: {
    passed: boolean;
    warnings?: string[];
    errors?: string[];
    repaired?: boolean;
    noteCount?: number;
  }): void {
    if (this.currentGeneration) {
      this.currentGeneration.validation = validation;
    }
  }

  trackInsertion(insertion: {
    method: 'tracktion_engine';
    trackIndex: number;
    trackName?: string;
    notesInserted: number;
    success: boolean;
    error?: string;
  }): void {
    if (this.currentGeneration) {
      this.currentGeneration.insertion = insertion;
    }
  }

  completeGeneration(result: {
    success: boolean;
    error?: string;
    plan?: string;
  }): MidiGenerationLog | null {
    if (!this.currentGeneration) {
      return null;
    }

    this.currentGeneration.result = {
      ...result,
      totalDuration: Date.now() - this.currentGeneration.timestamp
    };

    this.history.push(this.currentGeneration);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    const completed = this.currentGeneration;
    this.currentGeneration = null;

    this.logToConversation(completed);

    return completed;
  }

  getCurrentGeneration(): MidiGenerationLog | null {
    return this.currentGeneration;
  }

  getHistory(): MidiGenerationLog[] {
    return [...this.history];
  }

  clearHistory(): void {
    this.history = [];
    this.currentGeneration = null;
  }

  private logToConversation(log: MidiGenerationLog): void {
    console.error('[MidiGenerationTracker] MIDI Generation Details:', JSON.stringify({
      track: log.track,
      description: log.description,
      bars: log.bars,
      hasGenerationContext: log.generationContext?.hasConcurrentTracks || false,
      concurrentTracks: log.generationContext?.concurrentTrackCount || 0,
      concurrentTrackRoles: log.generationContext?.concurrentTrackRoles || [],
      llmAvailable: log.llmAvailable,
      llmResponseReceived: !!log.llmResponse,
      llmParseSuccess: log.llmResponse && !log.llmResponse.parseError,
      noteCount: log.validation?.noteCount || 0,
      validationPassed: log.validation?.passed,
      insertionSuccess: log.insertion?.success,
      notesInserted: log.insertion?.notesInserted || 0,
      finalSuccess: log.result.success,
      error: log.result.error,
      duration: log.result.totalDuration
    }, null, 2));
  }

  generateSummary(): Record<string, unknown> {
    const recent = this.history.slice(-10);

    return {
      totalGenerations: this.history.length,
      recentGenerations: recent.map((g: MidiGenerationLog) => ({
        timestamp: g.timestamp,
        track: g.track,
        description: g.description,
        success: g.result.success,
        noteCount: g.validation?.noteCount || 0,
        error: g.result.error,
        duration: g.result.totalDuration
      })),
      statistics: {
        successRate: this.history.length > 0 ? this.history.filter((g: MidiGenerationLog) => g.result.success).length / this.history.length : 0,
        averageDuration: this.history.length > 0 ? this.history.reduce((sum: number, g: MidiGenerationLog) => sum + g.result.totalDuration, 0) / this.history.length : 0,
        llmUsageRate: this.history.length > 0 ? this.history.filter((g: MidiGenerationLog) => g.llmAvailable).length / this.history.length : 0,
        validationPassRate: this.history.length > 0 ? this.history.filter((g: MidiGenerationLog) => g.validation?.passed).length / this.history.length : 0
      }
    };
  }
}

export const midiGenerationTracker = MidiGenerationTracker.getInstance();
