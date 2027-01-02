import { cutText } from './cut-text';

/** What the list of scenes shows in full (VerticalSceneNavigator); a longer one is for the musician to write. */
const MOST = 19;
const ENDS = /[\s,;:.\-–—/&+]+$/u;

/** The name of a scene that was given none: the start of its description, in whole words. Empty when there is nothing to name it by. */
export function sceneNameFrom(description: string): string {
  const text = description.trim().replace(/\s+/gu, ' ');
  let name = cutText(text, MOST);
  // The cut is inside a word: that word goes, unless it is the only one (or the script writes no spaces).
  if (name.length < text.length && text[name.length] !== ' ' && name.includes(' ')) name = name.slice(0, name.lastIndexOf(' '));
  return name.replace(ENDS, '');
}
