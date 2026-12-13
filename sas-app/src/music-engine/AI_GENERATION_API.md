# Music Engine API for AI Generation

This document describes the windowed getter methods designed specifically for providing context to LLMs during music generation tasks.

## Core Methods

### Getting Chords for a Specific Range

```typescript
// Get chords for bars 4-7 (4 bars starting at bar 4)
const chords = composition.getChordsInRange(4, 4);
// Returns: ['C:maj', 'A:min', 'F:maj', 'G:7', ...]
```

### Getting Key Information

```typescript
// Get the key at bar 8
const key = composition.getKeyAtBar(8);
// Returns: { tonic: 'G', mode: 'major' }

// Get all keys in a range (useful when key changes within the range)
const keys = composition.getKeysInRange(4, 8);
// Returns: [
//   { key: { tonic: 'C', mode: 'major' }, startBar: 4, bars: 4 },
//   { key: { tonic: 'G', mode: 'major' }, startBar: 8, bars: 4 }
// ]
```

### Getting Comprehensive Context for AI

```typescript
// Get everything needed for AI generation in one call
const context = composition.getContextForRange(12, 4);

// Returns:
{
  chords: [...],        // Chords in the specified range
  keys: [...],          // Key(s) in the range
  tempo: 120,           // BPM at this position
  timeSignature: { num: 4, den: 4 },
  previousChords: [...], // Previous 4 bars for context
  nextChords: [...]     // Next 4 bars for context
}
```

## Use Cases

### 1. Generate a 4-bar Chorus

```typescript
// User: "Generate a 4-bar chorus after the verse"

// Find where the verse ends
const verseSection = composition.getSectionAtBar(8);
const chorusStartBar = 12;

// Get context for AI
const context = composition.getContextForRange(chorusStartBar, 4);

// Send to LLM
const prompt = `
Generate a 4-bar chorus progression:
- Key: ${context.keys[0].key.tonic} ${context.keys[0].key.mode}
- Tempo: ${context.tempo} BPM
- Time Signature: ${context.timeSignature.num}/${context.timeSignature.den}
- Previous progression: ${context.previousChords?.join(' ')}
- Style: Pop/Rock
`;
```

### 2. Create a Variation of Existing Section

```typescript
// User: "Create a variation of the second verse"

// Find the second verse
const sectionInfo = composition.getSectionAtBar(16);
const loopInfo = composition.getLoopAtBar(16);

// Get the original chords
const originalChords = composition.getChordsInRange(16, 4);

// Get context
const context = composition.getContextForRange(16, 4);

const prompt = `
Create a variation of this progression:
Original: ${originalChords.join(' ')}
Key: ${context.keys[0].key.tonic} ${context.keys[0].key.mode}
Keep the same harmonic rhythm but add more movement
`;
```

### 3. Fill in a Gap in the Arrangement

```typescript
// User: "Add a 2-bar transition between verse and chorus"

const transitionBar = 8; // Where transition should go
const context = composition.getContextForRange(transitionBar, 2);

const prompt = `
Create a 2-bar transition:
- From: ${context.previousChords?.slice(-4).join(' ')} (end of verse)
- To: ${context.nextChords?.slice(0, 4).join(' ')} (start of chorus)
- Current key: ${context.keys[0].key.tonic} ${context.keys[0].key.mode}
- Make it build tension toward the chorus
`;
```

### 4. Extend a Section

```typescript
// User: "Extend the intro by 4 bars"

const introEndBar = 4;
const context = composition.getContextForRange(0, 4);

const prompt = `
Extend this intro progression by 4 bars:
Current intro: ${context.chords.join(' ')}
Key: ${context.keys[0].key.tonic} ${context.keys[0].key.mode}
Create a variation that builds anticipation for the verse
`;
```

## Location Methods

### Finding Musical Positions

```typescript
// Get section at a specific bar
const sectionInfo = composition.getSectionAtBar(12);
// Returns: { sectionId: 'section_123', sectionBar: 0 }

// Get loop at a specific bar
const loopInfo = composition.getLoopAtBar(12);
// Returns: { loopId: 'loop_456', loopBar: 0 }

// Get tempo at a bar
const tempo = composition.getTempoAtBar(12);
// Returns: 120

// Get time signature at a bar
const timeSig = composition.getTimeSignatureAtBar(12);
// Returns: { num: 4, den: 4 }
```

## Complete Example: AI Chord Generation Request

```typescript
async function generateChordsWithAI(
  composition: Composition,
  startBar: number,
  barCount: number,
  style: string,
  instructions: string
) {
  // Get comprehensive context
  const context = composition.getContextForRange(startBar, barCount);

  // Build structured prompt
  const prompt = {
    task: "Generate chord progression",
    position: {
      startBar,
      barCount,
      beatsPerBar: context.timeSignature.num,
    },
    musicalContext: {
      key: context.keys[0].key,
      tempo: context.tempo,
      timeSignature: context.timeSignature,
    },
    harmonicContext: {
      previousProgression: context.previousChords,
      nextProgression: context.nextChords,
      currentPlaceholder: context.chords,
    },
    style,
    specificInstructions: instructions,
    outputFormat: "Return chords in format 'C:maj', 'A:min', etc.",
  };

  // Send to LLM
  const generatedChords = await llm.generate(prompt);

  // Update the composition
  const loopInfo = composition.getLoopAtBar(startBar);
  if (loopInfo) {
    const loop = composition.getLoop(loopInfo.loopId);
    loop?.setChords(generatedChords);
  }

  return generatedChords;
}
```

## Key Benefits for AI Generation

1. **Precise Context**: Get exactly the musical information needed for a specific range
2. **Key Awareness**: Automatically handles key inheritance and changes
3. **Surrounding Context**: Provides previous/next chords for smooth transitions
4. **Flexible Queries**: Can query by bar range, not just structural boundaries
5. **Complete Information**: Single call gets all relevant musical parameters

This API design enables the AI to understand:
- Where in the song it's generating for
- What came before and what comes after
- The harmonic context (key, previous progressions)
- The rhythmic context (tempo, time signature)
- The structural context (section, loop information)

All of this information can be easily formatted into prompts for LLMs to generate musically coherent progressions that fit seamlessly into the existing composition.