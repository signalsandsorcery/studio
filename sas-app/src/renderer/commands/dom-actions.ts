/**
 * The SDK's DOM markers and the gestures on them (S-390). Panels are reached only through the markers the SDK's
 * `TrackRow` already renders (`data-track-db-id`, `sdk-prompt-input`, `sdk-generate-button`, `sdk-mute-button`,
 * `sdk-solo-button`, the row's volume range) — no plugin API is invented (SDK 3.23 `declareCommands` is M1). Every
 * gesture fires the same DOM events a person's input does, so the panel's OWN handler runs.
 */

export const ROW_WRAPPER = '[data-testid="sdk-track-row-wrapper"]';
export const TRACK_DB_ID_ATTR = 'data-track-db-id';
export const TRACK_ENGINE_ID_ATTR = 'data-track-id';
const SECTION_CONTENT_ID_PREFIX = 'accordion-content-';

/** Quote a value for an attribute selector. */
export function attrValue(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

/** The SDK row wrapper of a track, by DB id first, then engine id. */
export function findTrackRow(doc: ParentNode, trackId: string): HTMLElement | null {
  if (!trackId) return null;
  return (
    doc.querySelector<HTMLElement>(`${ROW_WRAPPER}[${TRACK_DB_ID_ATTR}=${attrValue(trackId)}]`) ??
    doc.querySelector<HTMLElement>(`${ROW_WRAPPER}[${TRACK_ENGINE_ID_ATTR}=${attrValue(trackId)}]`)
  );
}

/** The accordion section (panel id) an element sits in, or null. */
export function sectionOf(el: Element): string | null {
  const byId = el.closest(`[id^="${SECTION_CONTENT_ID_PREFIX}"]`);
  if (byId) return byId.id.slice(SECTION_CONTENT_ID_PREFIX.length);
  const byTestId = el.closest(`[data-testid^="${SECTION_CONTENT_ID_PREFIX}"]`);
  const tid = byTestId?.getAttribute('data-testid');
  return tid ? tid.slice(SECTION_CONTENT_ID_PREFIX.length) : null;
}

/** A panel's section content (rendered while it is open). */
export function sectionContent(doc: ParentNode, panelId: string): HTMLElement | null {
  return (
    doc.querySelector<HTMLElement>(`[id=${attrValue(SECTION_CONTENT_ID_PREFIX + panelId)}]`) ??
    doc.querySelector<HTMLElement>(`[data-testid=${attrValue(SECTION_CONTENT_ID_PREFIX + panelId)}]`)
  );
}

/** A panel's section header (the click that opens / closes it). */
export function sectionHeader(doc: ParentNode, panelId: string): HTMLElement | null {
  return doc.querySelector<HTMLElement>(`[data-testid=${attrValue(`accordion-header-${panelId}`)}]`);
}

/** A scene's card in the scene list. */
export function sceneCard(doc: ParentNode, sceneId: string): HTMLElement | null {
  return doc.querySelector<HTMLElement>(`[data-scene-id=${attrValue(sceneId)}]`);
}

export function volumeInput(row: ParentNode): HTMLInputElement | null {
  return row.querySelector<HTMLInputElement>('[data-testid="sdk-track-content"] input[type="range"]');
}

export function muteButton(row: ParentNode): HTMLButtonElement | null {
  return row.querySelector<HTMLButtonElement>('[data-testid="sdk-mute-button"]');
}

export function soloButton(row: ParentNode): HTMLButtonElement | null {
  return row.querySelector<HTMLButtonElement>('[data-testid="sdk-solo-button"]');
}

/** The SDK titles its M/S buttons by what a click would do: "Unmute track" ⇒ muted now. */
export function isMuted(button: HTMLElement): boolean {
  return (button.getAttribute('title') ?? '').toLowerCase().startsWith('unmute');
}

export function isSoloed(button: HTMLElement): boolean {
  return (button.getAttribute('title') ?? '').toLowerCase().startsWith('unsolo');
}

/** Preview under the chords, which reads Stop while they are played. */
export function chordPreviewButton(doc: ParentNode): HTMLButtonElement | null {
  return doc.querySelector<HTMLButtonElement>('[data-testid="chord-preview-button"]');
}

export function isPreviewing(button: HTMLElement): boolean {
  return (button.getAttribute('aria-label') ?? '').startsWith('Stop');
}

/** Why the chords cannot be played, when the row says so. */
export function chordPreviewError(doc: ParentNode): string | null {
  return doc.querySelector('[data-testid="chord-preview-error"]')?.getAttribute('title') ?? null;
}

export function promptInput(scope: ParentNode): HTMLInputElement | null {
  return scope.querySelector<HTMLInputElement>('[data-testid="sdk-prompt-input"]');
}

export function generateButton(scope: ParentNode): HTMLButtonElement | null {
  return scope.querySelector<HTMLButtonElement>('[data-testid="sdk-generate-button"]');
}

/**
 * A row is generating while the SDK disables its prompt for the run (`disabled={isGenerating}`) or titles its
 * Create button "Generating...".
 */
/**
 * The row's generation error, as the SDK row shows it (`sdk-error-indicator`, its title the error text), or null.
 * S-665: ui.panel.generate.click reads it once Create's generating state ends, so the command reports the panel's
 * actual result.
 */
export function rowError(row: ParentNode): string | null {
  const el = row.querySelector<HTMLElement>('[data-testid="sdk-error-indicator"]');
  if (!el) return null;
  const text = (el.getAttribute('title') ?? el.textContent ?? '').trim();
  return text.length > 0 ? text : 'Create failed';
}

export function isRowGenerating(row: ParentNode): boolean {
  const gen = generateButton(row);
  if (gen && (gen.getAttribute('title') ?? '').toLowerCase().startsWith('generating')) return true;
  const input = promptInput(row);
  return input !== null && input.disabled;
}

/**
 * Set an input's value the way typing does: through the prototype's native setter (so React's value tracker sees a
 * change) followed by an `input` event, which React turns into the input's `onChange`.
 */
export function setInputValue(input: HTMLInputElement, value: string): void {
  const proto = Object.getPrototypeOf(input) as object;
  const descriptor =
    Object.getOwnPropertyDescriptor(proto, 'value') ?? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (descriptor?.set) descriptor.set.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** A slider's release: the SDK fader commits its final value on mouseup / touchend. */
export function releasePointer(el: Element): void {
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
}

export function pressPointer(el: Element): void {
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
}

/** A click, as the pointer delivers it. */
export function clickElement(el: HTMLElement): void {
  el.click();
}
