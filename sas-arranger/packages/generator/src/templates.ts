/** Stage B data — form templates: song shapes as slot sequences. */

export type FormRole =
  | 'intro'
  | 'build'
  | 'drop'
  | 'breakdown'
  | 'verse'
  | 'chorus'
  | 'theme'
  | 'swell'
  | 'outro';

export interface TemplateSlot {
  formRole: FormRole;
  /** Multiplier over the assigned scene's repeat_count-scaled length. */
  lengthPolicy: 'x1' | 'x2' | 'half';
  /** Which energy tier of scene this slot wants. */
  wants: 'low' | 'mid' | 'peak';
}

export interface FormTemplate {
  id: string;
  genreHints: string[];
  slots: TemplateSlot[];
}

export const TEMPLATES: FormTemplate[] = [
  {
    id: 'club-arc-v1',
    genreHints: ['techno', 'house', 'club', 'edm', 'electronic', 'dance', 'funk'],
    slots: [
      { formRole: 'intro', lengthPolicy: 'x1', wants: 'low' },
      { formRole: 'build', lengthPolicy: 'x1', wants: 'mid' },
      { formRole: 'drop', lengthPolicy: 'x2', wants: 'peak' },
      { formRole: 'breakdown', lengthPolicy: 'x1', wants: 'low' },
      { formRole: 'drop', lengthPolicy: 'x2', wants: 'peak' },
      { formRole: 'outro', lengthPolicy: 'x1', wants: 'low' },
    ],
  },
  {
    id: 'ambient-arc-v1',
    genreHints: ['ambient', 'drone', 'cinematic', 'texture', 'atmospheric'],
    slots: [
      { formRole: 'intro', lengthPolicy: 'x1', wants: 'low' },
      { formRole: 'theme', lengthPolicy: 'x2', wants: 'mid' },
      { formRole: 'swell', lengthPolicy: 'x1', wants: 'peak' },
      { formRole: 'theme', lengthPolicy: 'x1', wants: 'mid' },
      { formRole: 'outro', lengthPolicy: 'x1', wants: 'low' },
    ],
  },
  {
    id: 'radio-arc-v1',
    genreHints: ['pop', 'hip hop', 'hiphop', 'rap', 'rnb', 'rock', 'song'],
    slots: [
      { formRole: 'intro', lengthPolicy: 'half', wants: 'low' },
      { formRole: 'verse', lengthPolicy: 'x1', wants: 'mid' },
      { formRole: 'chorus', lengthPolicy: 'x1', wants: 'peak' },
      { formRole: 'verse', lengthPolicy: 'x1', wants: 'mid' },
      { formRole: 'chorus', lengthPolicy: 'x2', wants: 'peak' },
      { formRole: 'outro', lengthPolicy: 'half', wants: 'low' },
    ],
  },
];

export function scoreTemplate(template: FormTemplate, genres: string[]): number {
  const text = genres.join(' ').toLowerCase();
  let score = 1;
  for (const hint of template.genreHints) {
    if (text.includes(hint)) score += 3;
  }
  return score;
}
