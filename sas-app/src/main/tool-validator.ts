import { EventEmitter } from 'events';
import { Tool } from '../shared/mcp-types';

interface ToolMismatch {
  requested: string;
  available: string[];
  timestamp: number;
  params?: any;
  suggestion?: string;
}

export class ToolValidator extends EventEmitter {
  private mismatches: Map<string, ToolMismatch> = new Map();
  private availableTools: string[] = [];
  private toolSuggestions: Map<string, string> = new Map();

  constructor() {
    super();
    this.initializeSuggestions();
  }

  private initializeSuggestions() {
    // Common pattern-based suggestions
    this.toolSuggestions.set('pattern:get_set_*__string', 'set_*');
    this.toolSuggestions.set('pattern:get_set_*__int', 'set_*');
    this.toolSuggestions.set('pattern:get_set_*__bool', 'set_*');
  }

  setAvailableTools(tools: Tool[]) {
    this.availableTools = tools.map(t => t.name);
    console.log('[ToolValidator] Available tools set:', this.availableTools);
  }

  recordMismatch(requestedTool: string, params?: any): string | null {
    if (this.availableTools.includes(requestedTool)) {
      return null; // Tool exists, no mismatch
    }

    // Find potential matches
    const suggestion = this.findBestMatch(requestedTool);
    
    const mismatch: ToolMismatch = {
      requested: requestedTool,
      available: this.availableTools,
      timestamp: Date.now(),
      params,
      suggestion
    };

    this.mismatches.set(requestedTool, mismatch);
    this.emit('mismatch', mismatch);

    console.warn(`[ToolValidator] Tool mismatch detected:
      Requested: ${requestedTool}
      Suggestion: ${suggestion || 'No suggestion found'}
      Available tools: ${this.availableTools.join(', ')}`);

    return suggestion || null;
  }

  private findBestMatch(requestedTool: string): string | undefined {
    // Direct mapping suggestions
    const directSuggestion = this.toolSuggestions.get(requestedTool);
    if (directSuggestion) return directSuggestion;

    // Pattern-based matching for the old DAW's API tool names
    if (requestedTool.includes('get_set_media_track_info__string')) {
      // Extract the property being set
      if (requestedTool.toLowerCase().includes('name')) {
        return this.findToolByPattern(['set_track_name', 'track_set_name', 'rename_track']);
      }
    }

    // Fuzzy matching based on similarity
    const matches = this.availableTools
      .map(tool => ({
        tool,
        score: this.calculateSimilarity(requestedTool.toLowerCase(), tool.toLowerCase())
      }))
      .filter(m => m.score > 0.5)
      .sort((a, b) => b.score - a.score);

    return matches[0]?.tool;
  }

  private calculateSimilarity(str1: string, str2: string): number {
    // Simple Jaccard similarity based on bigrams
    const getBigrams = (str: string) => {
      const bigrams = new Set<string>();
      for (let i = 0; i < str.length - 1; i++) {
        bigrams.add(str.substring(i, i + 2));
      }
      return bigrams;
    };

    const bigrams1 = getBigrams(str1);
    const bigrams2 = getBigrams(str2);
    
    const intersection = new Set([...bigrams1].filter(x => bigrams2.has(x)));
    const union = new Set([...bigrams1, ...bigrams2]);
    
    return intersection.size / union.size;
  }

  private findToolByPattern(patterns: string[]): string | undefined {
    for (const pattern of patterns) {
      const found = this.availableTools.find(tool => 
        tool.toLowerCase() === pattern.toLowerCase()
      );
      if (found) return found;
    }
    return undefined;
  }

  getMismatches(): ToolMismatch[] {
    return Array.from(this.mismatches.values());
  }

  generateMappingReport(): string {
    const mismatches = this.getMismatches();
    if (mismatches.length === 0) {
      return 'No tool mismatches detected.';
    }

    let report = '# Tool Mapping Report\n\n';
    report += `Total mismatches: ${mismatches.length}\n\n`;
    
    report += '## Suggested Mappings for toolNameMap\n\n';
    report += '```typescript\n';
    
    mismatches.forEach(m => {
      if (m.suggestion) {
        report += `  '${m.requested}': '${m.suggestion}',\n`;
      }
    });
    
    report += '```\n\n';
    
    report += '## Unresolved Mismatches\n\n';
    mismatches
      .filter(m => !m.suggestion)
      .forEach(m => {
        report += `- **${m.requested}** (no suggestion found)\n`;
      });

    return report;
  }

  exportMappings(): Record<string, string> {
    const mappings: Record<string, string> = {};
    
    this.getMismatches().forEach(m => {
      if (m.suggestion) {
        mappings[m.requested] = m.suggestion;
      }
    });
    
    return mappings;
  }
}

// Singleton instance
export const toolValidator = new ToolValidator();