/** The kind of sound a prompt asks for, by its words: what the AI that writes the part is told, on Desktop and on Web. */
const CATEGORIES: ReadonlyArray<readonly [RegExp, string]> = [
  // Order matters: instrument names before playing-style words (stab, chord, etc.)
  [/kick/, 'Kicks'],
  [/snare/, 'Snares'],
  [/hat|hi-hat|hihat/, 'Hats'],
  [/808/, '808s'],
  [/drum|perc|cymbal/, 'Percussion'],
  [/bass|sub/, 'Basses'],
  [/piano/, 'Pianos'],
  [/organ/, 'Organs'],
  [/guitar/, 'Guitars'],
  [/brass/, 'Brass'],
  [/string/, 'Strings'],
  [/wind|flute/, 'Winds'],
  [/bell/, 'Bells'],
  [/mallet/, 'Mallets'],
  [/vocal|voice/, 'Vocals'],
  [/pad|ambient|lush|warm/, 'Pads'],
  [/atmosphere/, 'Atmospheres'],
  [/drone/, 'Drones'],
  [/soundscape/, 'Soundscapes'],
  [/pluck|stab/, 'Plucks'],
  [/key|chord|harmony/, 'Keys'],
  [/fx|effect|riser|sweep|impact/, 'FX'],
  [/lead|melody|solo/, 'Synths'],
  [/arp|sequence|pattern|rhythm/, 'Synths'],
];

export function presetCategoryOf(description: string): string {
  const words = description.toLowerCase();
  return CATEGORIES.find(([pattern]) => pattern.test(words))?.[1] ?? 'Synths';
}
