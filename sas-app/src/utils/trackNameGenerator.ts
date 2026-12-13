/**
 * Track Name Generator
 * 
 * Generates sequential track names in the format: [letter][int][int]
 * Examples: a01, a02, ..., a99, b01, b02, ..., z99
 * 
 * Total possible names: 26 letters × 99 numbers = 2,574 unique names
 */

export interface TrackNameGeneratorOptions {
  existingNames?: string[];
  caseSensitive?: boolean;
}

/**
 * Parses a track name to extract the letter and number components
 * @param name Track name to parse
 * @returns Object with letter and number, or null if invalid format
 */
export function parseTrackName(name: string): { letter: string; number: number } | null {
  // Match pattern: single letter followed by exactly 2 digits
  const match = name.match(/^([a-zA-Z])(\d{2})$/);
  
  if (!match) {
    return null;
  }
  
  const letter = match[1].toLowerCase();
  const number = parseInt(match[2], 10);
  
  // Validate number is in range 1-99
  if (number < 1 || number > 99) {
    return null;
  }
  
  return { letter, number };
}

/**
 * Converts a sequential index to a track name
 * @param index Sequential index (0-based)
 * @returns Track name in format [letter][int][int]
 */
export function indexToTrackName(index: number): string {
  if (index < 0 || index >= 26 * 99) {
    throw new Error(`Index ${index} out of range (0-${26 * 99 - 1})`);
  }
  
  const letterIndex = Math.floor(index / 99);
  const numberIndex = index % 99;
  
  const letter = String.fromCharCode(97 + letterIndex); // 97 = 'a'
  const number = String(numberIndex + 1).padStart(2, '0');
  
  return `${letter}${number}`;
}

/**
 * Converts a track name to a sequential index
 * @param name Track name in format [letter][int][int]
 * @returns Sequential index (0-based), or -1 if invalid
 */
export function trackNameToIndex(name: string): number {
  const parsed = parseTrackName(name);
  if (!parsed) {
    return -1;
  }
  
  const letterIndex = parsed.letter.charCodeAt(0) - 97; // 97 = 'a'
  const numberIndex = parsed.number - 1;
  
  return letterIndex * 99 + numberIndex;
}

/**
 * Finds the highest sequential track name from a list
 * @param names Array of track names
 * @param caseSensitive Whether to consider case in comparison
 * @returns Highest track name found, or null if no valid names
 */
export function findHighestTrackName(
  names: string[], 
  caseSensitive: boolean = false
): string | null {
  let highestIndex = -1;
  let highestName: string | null = null;
  
  for (const name of names) {
    const normalizedName = caseSensitive ? name : name.toLowerCase();
    const index = trackNameToIndex(normalizedName);
    
    if (index > highestIndex) {
      highestIndex = index;
      // Keep the original name if case-sensitive, otherwise use normalized
      highestName = caseSensitive ? name : normalizedName;
    }
  }
  
  return highestName;
}

/**
 * Generates the next available track name
 * @param options Configuration options
 * @returns Next available track name
 */
export function generateNextTrackName(options: TrackNameGeneratorOptions = {}): string {
  const { existingNames = [], caseSensitive = false } = options;
  
  if (existingNames.length === 0) {
    return 'a01';
  }
  
  // Find the highest existing track name
  const highestName = findHighestTrackName(existingNames, caseSensitive);
  
  if (!highestName) {
    // No valid track names found, start from beginning
    return 'a01';
  }
  
  // Get the index of the highest name and increment
  const currentIndex = trackNameToIndex(highestName);
  const nextIndex = currentIndex + 1;
  
  // Check if we've exhausted all possible names
  if (nextIndex >= 26 * 99) {
    throw new Error('All possible track names (a01-z99) have been used');
  }
  
  return indexToTrackName(nextIndex);
}

/**
 * Checks if a name follows the track naming convention
 * @param name Name to check
 * @returns True if valid track name format
 */
export function isValidTrackName(name: string): boolean {
  return parseTrackName(name) !== null;
}

/**
 * Gets all existing track names that follow the naming convention
 * @param names Array of all track names
 * @param caseSensitive Whether to consider case
 * @returns Array of valid track names
 */
export function filterValidTrackNames(
  names: string[], 
  caseSensitive: boolean = false
): string[] {
  return names.filter(name => {
    const normalizedName = caseSensitive ? name : name.toLowerCase();
    return isValidTrackName(normalizedName);
  }).map(name => caseSensitive ? name : name.toLowerCase());
}

/**
 * Generates a batch of sequential track names
 * @param count Number of names to generate
 * @param options Configuration options
 * @returns Array of generated track names
 */
export function generateTrackNameBatch(
  count: number, 
  options: TrackNameGeneratorOptions = {}
): string[] {
  if (count <= 0) {
    return [];
  }
  
  const names: string[] = [];
  const existingNames = [...(options.existingNames || [])];
  
  for (let i = 0; i < count; i++) {
    const nextName = generateNextTrackName({ 
      ...options, 
      existingNames: [...existingNames, ...names] 
    });
    names.push(nextName);
  }
  
  return names;
}