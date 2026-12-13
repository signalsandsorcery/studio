/**
 * IPC deck:play Integration Tests
 *
 * CRITICAL: These tests verify the ACTUAL IPC handler code doesn't violate
 * deck independence rules. The bug we fixed was in the IPC handler, not
 * PlaybackRuleEngine, so we need tests at this level.
 *
 * These tests scan the actual ipc.ts source code to detect violations.
 * They will FAIL if someone adds code that:
 * - Calls deckStop('loop-a') when deckId is 'loop-b'
 * - Calls deckStop('loop-b') when deckId is 'loop-a' or 'transition'
 * - Mutes loop-b content when playing loop-a (or vice versa)
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

// Read the actual IPC source code
const ipcSourcePath = path.join(__dirname, '..', 'ipc-handlers', 'deck.ts');
const ipcSource = fs.readFileSync(ipcSourcePath, 'utf-8');
// track:* handlers were extracted to ipc-handlers/track.ts (god-file split W8).
const trackSourcePath = path.join(__dirname, '..', 'ipc-handlers', 'track.ts');
const trackSource = fs.readFileSync(trackSourcePath, 'utf-8');

// The deck:play implementation: `runDeckPlay` (S-111: the IPC handler and the
// deck_play tool both delegate to it), from its declaration to its closing brace.
function extractDeckPlayHandler(source: string): string {
  const handlerStart = source.indexOf('export async function runDeckPlay(');
  if (handlerStart === -1) {
    throw new Error('Could not find runDeckPlay (the deck:play implementation) in deck.ts');
  }
  const handlerEnd = source.indexOf('\n}\n', handlerStart);
  return source.substring(handlerStart, handlerEnd !== -1 ? handlerEnd : source.length);
}

describe('IPC deck:play Handler - Static Analysis for Deck Independence Violations', () => {
  const deckPlayHandler = extractDeckPlayHandler(ipcSource);

  describe('CRITICAL: No code that stops loop-a when playing loop-b', () => {
    it('should NOT contain deckStop("loop-a") in loop-b specific code blocks', () => {
      // Look for patterns that indicate loop-b code affecting loop-a
      const violations: string[] = [];

      // Pattern 1: If deckId === 'loop-b' followed by deckStop('loop-a') or setSceneMute on loop-a content
      const loopBBlock = /if\s*\(\s*deckId\s*===\s*['"]loop-b['"]\s*\)[\s\S]*?(?=if\s*\(\s*deckId|$)/g;
      const loopBMatches = deckPlayHandler.match(loopBBlock);

      if (loopBMatches) {
        for (const match of loopBMatches) {
          // Check for deckStop('loop-a') in this block
          if (/deckStop\s*\(\s*['"]loop-a['"]\s*\)/.test(match)) {
            violations.push('Found deckStop("loop-a") in loop-b code block');
          }
          // Check for engine.deckStop with loop-a
          if (/engine\.deckStop\s*\(\s*['"]loop-a['"]\s*\)/.test(match)) {
            violations.push('Found engine.deckStop("loop-a") in loop-b code block');
          }
          // Check for syncPlayingState('loop-a', false) - stopping loop-a's state
          if (/syncPlayingState\s*\(\s*['"]loop-a['"].*false\s*\)/.test(match)) {
            violations.push('Found syncPlayingState("loop-a", false) in loop-b code block');
          }
        }
      }

      if (violations.length > 0) {
        throw new Error(
          'DECK INDEPENDENCE VIOLATION DETECTED IN IPC HANDLER!\n\n' +
          'The deck:play handler contains code that makes loop-b affect loop-a.\n' +
          'This violates the deck independence rule.\n\n' +
          'Violations found:\n' +
          violations.map((v) => `  - ${v}`).join('\n') +
          '\n\nCross-deck stops belong to PlaybackRuleEngine.prepareForPlayback(), not the handler.'
        );
      }

      expect(violations).toHaveLength(0);
    });

    it('should NOT contain deckStop("transition") in loop-b specific code blocks', () => {
      const violations: string[] = [];

      const loopBBlock = /if\s*\(\s*deckId\s*===\s*['"]loop-b['"]\s*\)[\s\S]*?(?=if\s*\(\s*deckId|$)/g;
      const loopBMatches = deckPlayHandler.match(loopBBlock);

      if (loopBMatches) {
        for (const match of loopBMatches) {
          if (/deckStop\s*\(\s*['"]transition['"]\s*\)/.test(match)) {
            violations.push('Found deckStop("transition") in loop-b code block');
          }
          if (/engine\.deckStop\s*\(\s*['"]transition['"]\s*\)/.test(match)) {
            violations.push('Found engine.deckStop("transition") in loop-b code block');
          }
        }
      }

      expect(violations).toHaveLength(0);
    });
  });

  describe('CRITICAL: No code that stops loop-b when playing loop-a', () => {
    it('should NOT contain deckStop("loop-b") in loop-a specific code blocks', () => {
      const violations: string[] = [];

      const loopABlock = /if\s*\(\s*deckId\s*===\s*['"]loop-a['"]\s*\)[\s\S]*?(?=if\s*\(\s*deckId|$)/g;
      const loopAMatches = deckPlayHandler.match(loopABlock);

      if (loopAMatches) {
        for (const match of loopAMatches) {
          if (/deckStop\s*\(\s*['"]loop-b['"]\s*\)/.test(match)) {
            violations.push('Found deckStop("loop-b") in loop-a code block');
          }
          if (/engine\.deckStop\s*\(\s*['"]loop-b['"]\s*\)/.test(match)) {
            violations.push('Found engine.deckStop("loop-b") in loop-a code block');
          }
        }
      }

      expect(violations).toHaveLength(0);
    });

    it('should NOT contain setSceneMute on loop-b content in loop-a specific code blocks', () => {
      const violations: string[] = [];

      const loopABlock = /if\s*\(\s*deckId\s*===\s*['"]loop-a['"]\s*[\s\S]*?(?=if\s*\(\s*deckId\s*===|$)/g;
      const loopAMatches = deckPlayHandler.match(loopABlock);

      if (loopAMatches) {
        for (const match of loopAMatches) {
          // Check for muting loop-b content (e.g., engineFolderId from loopBAssignment)
          if (/setSceneMute\s*\(\s*loopBAssignment/.test(match)) {
            violations.push('Found setSceneMute on loopBAssignment in loop-a code block');
          }
        }
      }

      expect(violations).toHaveLength(0);
    });
  });

  describe('CRITICAL: No code that stops loop-b when playing transition', () => {
    it('should NOT contain deckStop("loop-b") in transition specific code blocks', () => {
      const violations: string[] = [];

      const transitionBlock = /if\s*\(\s*deckId\s*===\s*['"]transition['"]\s*\)[\s\S]*?(?=if\s*\(\s*deckId|$)/g;
      const transitionMatches = deckPlayHandler.match(transitionBlock);

      if (transitionMatches) {
        for (const match of transitionMatches) {
          if (/deckStop\s*\(\s*['"]loop-b['"]\s*\)/.test(match)) {
            violations.push('Found deckStop("loop-b") in transition code block');
          }
        }
      }

      expect(violations).toHaveLength(0);
    });
  });

  describe('Handler structure verification', () => {
    it('should contain the cross-deck protective comment', () => {
      // Verify the protective comment exists: both decks share one output and
      // every cross-deck effect belongs to the rule engine, never the handler.
      expect(deckPlayHandler).toContain('CROSS-DECK EFFECTS BELONG TO THE RULE ENGINE');
      expect(deckPlayHandler).toContain('DO NOT add code here that makes loop-b affect loop-a');
    });

    it('should delegate to PlaybackRuleEngine for mutual exclusivity', () => {
      // Verify it uses the rule engine
      expect(deckPlayHandler).toContain('getPlaybackRuleEngine');
      expect(deckPlayHandler).toContain('prepareForPlayback');
    });

    it('should NOT have hardcoded deck stopping logic outside of comments', () => {
      // Count actual deckStop calls (not in comments)
      const lines = deckPlayHandler.split('\n');
      const deckStopCalls = lines.filter((line) => {
        const trimmed = line.trim();
        // Skip comments
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
        // Check for deckStop calls
        return /deckStop\s*\(/.test(trimmed);
      });

      // There should be NO direct deckStop calls in the handler
      // All stopping should be delegated to PlaybackRuleEngine
      if (deckStopCalls.length > 0) {
        console.warn('Found direct deckStop calls in deck:play handler:');
        deckStopCalls.forEach((line) => console.warn(`  ${line.trim()}`));
      }

      expect(deckStopCalls).toHaveLength(0);
    });
  });
});

describe('IPC deck:play Handler - Position Reset on Same Scene', () => {
  const deckPlayHandler = extractDeckPlayHandler(ipcSource);

  it('should reset position when playing the same scene that is already loaded', () => {
    // Extract the loop-b block
    const loopBBlock = /if\s*\(\s*deckId\s*===\s*['"]loop-b['"]\s*\)[\s\S]*?(?=\/\/\s*={10,}\s*\n\s*\/\/\s*NON-LOOP-B|$)/;
    const match = deckPlayHandler.match(loopBBlock);

    expect(match).not.toBeNull();
    const loopBCode = match![0];

    // When currentSceneId === contentId (same scene already loaded), the handler
    // must call performanceDeckStopAndReset() to reset position to 0.
    // Without this, resuming after stop would continue from the stopped position.
    expect(loopBCode).toContain('performanceDeckStopAndReset');

    // Verify the reset is in the "else" branch (same scene already loaded)
    // The pattern should be: if (currentSceneId !== contentId) { loadFile } else { stopAndReset }
    const elseResetPattern = /else\s*\{[\s\S]*?performanceDeckStopAndReset/;
    expect(elseResetPattern.test(loopBCode)).toBe(true);
  });
});

// D-674: the loop-b render lookup (BPM + bars filter, SimpleLoopPlayer sync) went with Deck B.

describe('IPC deck:play Handler - Cross-Reference with PlaybackRuleEngine', () => {
  it('should not bypass PlaybackRuleEngine with direct engine calls', () => {
    const deckPlayHandler = extractDeckPlayHandler(ipcSource);

    // Look for direct engine.deckStop calls that bypass the rule engine
    const directStopCalls = deckPlayHandler.match(/await\s+engine\.deckStop\s*\(/g) || [];

    if (directStopCalls.length > 0) {
      throw new Error(
        'ARCHITECTURE VIOLATION: Direct engine.deckStop() calls found in deck:play handler!\n\n' +
        'All deck stopping should go through PlaybackRuleEngine.prepareForPlayback().\n' +
        `Found ${directStopCalls.length} direct call(s).`
      );
    }

    expect(directStopCalls).toHaveLength(0);
  });
});
