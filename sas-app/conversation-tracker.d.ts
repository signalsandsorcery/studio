export class ConversationTracker {
  sessionName: string;
  timestamp: string;
  conversations: any[];
  failurePatterns: Record<string, any>;
  improvementSuggestions: any[];
  trackingDir: string;
  sessionFile: string;

  constructor(sessionName?: string);
  
  trackConversation(conversationData: any): void;
  analyzeConversation(conversationData: any): any;
  startConversation(options: any): string;
  trackUserInput(conversationId: string, input: string, metadata?: any): void;
  trackLLMPrompt(conversationId: string, prompt: any): void;
  trackLLMResponse(conversationId: string, response: any): void;
  trackMCPExecution(conversationId: string, execution: any): void;
  trackBridgeResponse(conversationId: string, response: any): void;
  trackFinalResponse(conversationId: string, response: string): void;
  endConversation(conversationId: string, result: any): void;

  // Loop Workstation specific tracking methods
  trackLoopWorkstationGeneration(data: {
    trackId: string;
    trackIndex: number;
    trackName: string;
    prompt: string;
    role?: string;
    key: any;
    chordProgression: string[];
    tempo: number;
    bars: number;
    timeSignature?: any;
    steps?: any[];
    llmPrompt?: string;
    llmResponse?: any;
    midiGenerated?: boolean;
    engineUpdated?: boolean;
    startTime?: number;
    endTime?: number;
    llmDuration?: number;
    engineUpdateDuration?: number;
    error?: any;
    success?: boolean;
  }): any;

  trackChordProgressionChange(data: {
    oldProgression: string[];
    newProgression: string[];
    oldKey: any;
    newKey: any;
    trigger?: string;
    affectedTracks?: string[];
  }): any;

  trackLoopWorkstationStep(data: {
    stepName: string;
    trackId?: string;
    method: string;
    params: any;
    result?: any;
    duration?: number;
    error?: any;
  }): any;

  saveSession(): void;
  getSessionFilePath(): string;
}