/**
 * The first `max` units of a text, and never half of a character: an emoji is two units, and a text that ends in the first of
 * them is no text any more (the arranger's service refuses it).
 */
export function cutText(text: string, max: number): string {
  const inPair = max > 0 && max < text.length && /[\uD800-\uDBFF]/.test(text[max - 1]) && /[\uDC00-\uDFFF]/.test(text[max]);
  return text.slice(0, inPair ? max - 1 : max);
}

/** The text without halves of characters: older projects may hold one at the end of a name that was cut. */
export const wholeText = (text: string): string => text.replace(/[\uD800-\uDFFF]/gu, '');

/** What is sent to a server: as JSON, and no text in it holds half of a character (a server refuses the whole of it then). */
export const jsonToSend = (body: unknown): string =>
  JSON.stringify(body, (_name, value: unknown) => (typeof value === 'string' ? wholeText(value) : value));
