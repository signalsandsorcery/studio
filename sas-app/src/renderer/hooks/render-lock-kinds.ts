/**
 * Render-lock holders that are BACKGROUND work (S-115): the arranger's stem
 * prep runs only while nothing plays and steps aside the moment the user
 * needs the engine (the main-process lock asks it to yield) — so it never
 * disables a Play button and never toasts; the arrangement pane shows it
 * calmly ("Preparing 3/12…").
 */
export const BACKGROUND_RENDER_KINDS: ReadonlySet<string> = new Set(['arrangement-prep']);
