/**
 * Theme tokens: the ONLY styling this package ships. Components never load
 * CSS; colours, fonts and sizes come from these tokens (inline styles and
 * canvas paint), and every part also carries a className hook
 * (`classNames`) and `data-sas-*` attributes so a host's Tailwind or global
 * CSS can skin the rest. The defaults are the Magic Terminal palette
 * (sas-app's tailwind tokens), which the web app already uses.
 */
export interface ArrangerTheme {
  background: string;
  surface: string;
  surfaceRaised: string;
  gridLine: string;
  barLine: string;
  boundary: string;
  text: string;
  textMuted: string;
  textStrong: string;
  accent: string;
  /** A home layer that plays. */
  on: string;
  /** A guest layer that plays (a layer visiting another scene's instance). */
  guest: string;
  /** Fade wedges and the loop / fill glyph colours of the read-only grid. */
  fade: string;
  fill: string;
  loop: string;
  loopMirror: string;
  loopTick: string;
  blend: string;
  selection: string;
  insertion: string;
  playhead: string;
  paintOn: string;
  paintOff: string;
  missing: string;
  phaseJump: string;
  /** A placed treatment that replaces its lane's audio (a fill, a sweep…). */
  treatment: string;
  /** A placed treatment that adds on top (a crash wash, an asset hit or riser). */
  treatmentAdd: string;
  /** The loop range (S-177): shaded on the ruler and, lighter, across the lanes; the looped section's ⟲. */
  loopRegion: string;
  /** The loop markers on the ruler and the range's edges across the lanes (S-177). */
  loopMarker: string;
  /** A stem's waveform drawn in its runs (the `peaks` prop). */
  laneWave: string;
  /** A fade's curve line (the shade above it is the background). */
  fadeCurve: string;
  /** The fade handles at a run's top corners. */
  fadeHandle: string;
  /** A lane's gain envelope line and points (S-102). */
  gainLine: string;
  /** The corner ticks either side of a clip boundary (S-117). */
  clipEdge: string;
  /** A row's M (mute) and S (solo) buttons when on (S-166). */
  mute: string;
  solo: string;
  linkBadge: string;
  newBadge: string;
  stale: string;
  rendering: string;
  fresh: string;
  veil: string;
  aimSection: string;
  aimSeam: string;
  waveDim: string;
  wave: string;
  activeBand: string;
  activeEdge: string;
  /** What just changed on another device (S-199, the `flash` prop): a brief outline on its sections and rows. */
  flash: string;
  fontFamily: string;
  monoFontFamily: string;
  /** Editor geometry, px. */
  rowHeight: number;
  groupHeight: number;
  rulerHeight: number;
  stripHeight: number;
  gutterWidth: number;
}

export const DEFAULT_THEME: ArrangerTheme = {
  background: '#0c1016',
  surface: '#111722',
  surfaceRaised: '#18202d',
  gridLine: '#131a26',
  barLine: '#1a2331',
  boundary: '#1f2a3a',
  text: '#aab8c7',
  textMuted: '#6b7a8c',
  textStrong: '#f7fffb',
  accent: '#6af2c5',
  on: '#3bae8e',
  guest: '#9b8cff',
  fade: 'rgba(59, 174, 142, 0.45)',
  fill: '#ffb347',
  loop: 'rgba(155, 140, 255, 0.7)',
  loopMirror: 'rgba(155, 140, 255, 0.38)',
  loopTick: '#f7fffb',
  blend: 'rgba(255, 179, 71, 0.12)',
  selection: 'rgba(106, 242, 197, 0.22)',
  insertion: '#6af2c5',
  playhead: '#f7fffb',
  paintOn: 'rgba(106, 242, 197, 0.55)',
  paintOff: 'rgba(255, 107, 107, 0.45)',
  missing: 'rgba(255, 107, 107, 0.18)',
  phaseJump: '#ffb347',
  treatment: '#ffb347',
  treatmentAdd: '#f27ab8',
  loopRegion: 'rgba(106, 168, 242, 0.35)',
  loopMarker: '#6aa8f2',
  laneWave: 'rgba(8, 30, 24, 0.72)',
  fadeCurve: '#e8fff6',
  fadeHandle: '#ffffff',
  gainLine: '#ffd36a',
  clipEdge: '#0d1117',
  mute: '#ff8f5a',
  solo: '#ffd36a',
  linkBadge: '#9b8cff',
  newBadge: '#ffb347',
  stale: '#ffb347',
  rendering: '#6aa8f2',
  fresh: '#3bae8e',
  veil: 'rgba(5, 6, 8, 0.66)',
  aimSection: '#6af2c5',
  aimSeam: '#ffb347',
  waveDim: '#1e4a3c',
  wave: '#6af2c5',
  activeBand: 'rgba(106, 242, 197, 0.16)',
  activeEdge: 'rgba(106, 242, 197, 0.5)',
  flash: '#ffd166',
  fontFamily: 'system-ui, sans-serif',
  monoFontFamily: 'ui-monospace, monospace',
  rowHeight: 22,
  groupHeight: 20,
  rulerHeight: 18,
  stripHeight: 30,
  gutterWidth: 160,
};

export function resolveTheme(theme?: Partial<ArrangerTheme>): ArrangerTheme {
  return theme ? { ...DEFAULT_THEME, ...theme } : DEFAULT_THEME;
}

/** Join class names, skipping empties. */
export function cx(...names: Array<string | false | null | undefined>): string | undefined {
  const out = names.filter(Boolean).join(' ');
  return out.length > 0 ? out : undefined;
}

/**
 * The playhead as an OUTSIDE-React subscription store (the web's
 * PlaybackPositionStore satisfies it): hosts write it per animation frame and
 * components paint from it imperatively, never re-rendering per frame.
 */
export interface PositionStore {
  get(): number;
  subscribe(listener: (value: number) => void): () => void;
}
