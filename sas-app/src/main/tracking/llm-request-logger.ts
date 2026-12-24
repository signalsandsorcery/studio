/**
 * Simple LLM Request/Response Logger
 *
 * Captures LLM interactions for manual review.
 * Creates human-readable markdown files for each generation.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentRecordsDirUnder, llmLogsDirUnder } from '../../shared/paths';
import { app } from 'electron';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';

interface LLMLogEntry {
  generationId: string;
  attemptNumber: number;
  maxAttempts: number;
  timestamp: string;
  trackName: string;
  description: string;
  bars: number;
  key?: string;
  mode?: string;
  /** Scene meter "N/D" (Migration 078); absent = 4/4 (legacy entries). */
  timeSignature?: string;

  chordProgression?: {
    chordsPerBeat: string[];
    barsPerChord?: number;
    key?: string;
    mode?: string;
  };

  concurrentTracks?: Array<{
    role: string;
    category?: string;
    trackId?: string;
    noteCount: number;
    notesByChord?: Array<{
      chord: string;
      startQn: number;
      endQn: number;
      notes: Array<{
        start_qn: number;
        dur_qn: number;
        pitch: number;
        vel: number;
        chan: number;
      }>;
    }>;
  }>;

  systemPrompt: string;
  userPrompt: string;
  llmResponse: string;

  success: boolean;
  noteCount?: number;
  errors?: string[];
  duration: number;
}

class LLMRequestLogger {
  private static instance: LLMRequestLogger;
  private logDir: string | null = null;

  private getLogDirectory(): string {
    if (!this.logDir) {
      this.logDir = llmLogsDirUnder(app.getPath('home'), app.getPath('userData'));
      // Guard: never write inside an asar archive (macOS and Windows; Linux logs are never under the app)
      if (process.platform !== 'linux' && this.logDir.includes('.asar')) {
        this.logDir = path.join(agentRecordsDirUnder(os.homedir()), 'llm-logs');
        console.warn(`[LLMRequestLogger] Detected asar path, falling back to: ${this.logDir}`);
      }
      this.ensureLogDir();
    }
    return this.logDir;
  }

  static getInstance(): LLMRequestLogger {
    if (!LLMRequestLogger.instance) {
      LLMRequestLogger.instance = new LLMRequestLogger();
    }
    return LLMRequestLogger.instance;
  }

  private ensureLogDir(): void {
    const dir = this.logDir;
    if (dir && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      console.log(`[LLMRequestLogger] Created log directory: ${dir}`);
    }
  }

  logGeneration(entry: LLMLogEntry): void {
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safeTrackName = entry.trackName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const shortId = entry.generationId.substring(0, 8);
      const filename = `${timestamp}_${safeTrackName}_${shortId}_attempt${entry.attemptNumber}.md`;
      const filepath = path.join(this.getLogDirectory(), filename);

      const markdown = this.formatAsMarkdown(entry);
      fs.writeFileSync(filepath, markdown, 'utf-8');

      console.log(`[LLMRequestLogger] Logged attempt ${entry.attemptNumber}/${entry.maxAttempts} to: ${filepath}`);
    } catch (error) {
      console.error('[LLMRequestLogger] Failed to write log:', error);
    }
  }

  private formatAsMarkdown(entry: LLMLogEntry): string {
    const lines: string[] = [];

    lines.push(`# MIDI Generation Log`);
    lines.push(``);
    lines.push(`**Status:** ${entry.success ? 'Success' : 'Failed'}`);
    lines.push(`**Attempt:** ${entry.attemptNumber}/${entry.maxAttempts}`);
    lines.push(`**Generation ID:** ${entry.generationId}`);
    lines.push(`**Timestamp:** ${entry.timestamp}`);
    lines.push(``);

    lines.push(`## Generation Request`);
    lines.push(``);
    lines.push(`- **Track:** ${entry.trackName}`);
    lines.push(`- **Description:** ${entry.description}`);
    lines.push(`- **Bars:** ${entry.bars}`);
    if (entry.timeSignature && entry.timeSignature !== '4/4') {
      lines.push(`- **Time Signature:** ${entry.timeSignature}`);
    }
    if (entry.key) lines.push(`- **Key:** ${entry.key}`);
    if (entry.mode) lines.push(`- **Mode:** ${entry.mode}`);
    lines.push(``);

    if (entry.chordProgression) {
      lines.push(`## Chord Progression`);
      lines.push(``);
      if (entry.chordProgression.key) {
        lines.push(`**Key:** ${entry.chordProgression.key}`);
      }
      if (entry.chordProgression.chordsPerBeat && entry.chordProgression.chordsPerBeat.length > 0) {
        lines.push(``);
        lines.push(`**Beat-by-Beat:**`);
        lines.push(``);
        // Chart stride = the scene meter's numerator (slots per bar);
        // mirrors buildMidiContextSection in midi-prompt-context.ts.
        const beatsPerBar =
          tryParseTimeSignature(entry.timeSignature ?? '')?.slotsPerBar ?? 4;
        for (let i = 0; i < entry.chordProgression.chordsPerBeat.length; i += beatsPerBar) {
          const bar = Math.floor(i / beatsPerBar) + 1;
          const beats = entry.chordProgression.chordsPerBeat.slice(i, i + beatsPerBar);
          lines.push(`Bar ${bar}: ${beats.join(' | ')}`);
        }
      }
      lines.push(``);
    }

    if (entry.concurrentTracks && entry.concurrentTracks.length > 0) {
      lines.push(`## Concurrent Tracks (${entry.concurrentTracks.length})`);
      lines.push(``);

      for (const track of entry.concurrentTracks) {
        lines.push(`### ${track.role}${track.category ? ` (${track.category})` : ''}`);
        lines.push(``);
        lines.push(`- **Note Count:** ${track.noteCount}`);
        if (track.trackId) lines.push(`- **Track ID:** ${track.trackId}`);

        if (track.notesByChord && track.notesByChord.length > 0) {
          lines.push(``);
          lines.push(`**Notes by Chord:**`);
          lines.push(``);

          for (const segment of track.notesByChord) {
            lines.push(`#### ${segment.chord} (${segment.startQn} - ${segment.endQn} qn)`);
            lines.push(``);

            if (segment.notes.length > 0) {
              lines.push(`| Start | Duration | Pitch | Velocity | Channel |`);
              lines.push(`|-------|----------|-------|----------|---------|`);

              for (const note of segment.notes) {
                lines.push(`| ${note.start_qn} | ${note.dur_qn} | ${note.pitch} | ${note.vel} | ${note.chan} |`);
              }
              lines.push(``);
            } else {
              lines.push(`*No notes in this segment*`);
              lines.push(``);
            }
          }
        }
        lines.push(``);
      }
    }

    lines.push(`## System Prompt`);
    lines.push(``);
    lines.push('```');
    lines.push(entry.systemPrompt);
    lines.push('```');
    lines.push(``);

    lines.push(`## User Prompt`);
    lines.push(``);
    lines.push('```');
    lines.push(entry.userPrompt);
    lines.push('```');
    lines.push(``);

    lines.push(`## LLM Response`);
    lines.push(``);
    lines.push('```json');
    lines.push(entry.llmResponse);
    lines.push('```');
    lines.push(``);

    lines.push(`## Results`);
    lines.push(``);
    lines.push(`- **Success:** ${entry.success ? 'Yes' : 'No'}`);
    if (entry.noteCount !== undefined) {
      lines.push(`- **Notes Generated:** ${entry.noteCount}`);
    }
    if (entry.errors && entry.errors.length > 0) {
      lines.push(`- **Errors:**`);
      for (const error of entry.errors) {
        lines.push(`  - ${error}`);
      }
    }
    lines.push(`- **Duration:** ${entry.duration}ms`);
    lines.push(``);

    return lines.join('\n');
  }

  getLogDir(): string {
    return this.getLogDirectory();
  }
}

export function getLLMRequestLogger(): LLMRequestLogger {
  return LLMRequestLogger.getInstance();
}
