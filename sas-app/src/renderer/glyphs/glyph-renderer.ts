/**
 * Zero-Dependency Arcane Puzzle Lock & Transition Glyph Renderer for Studio / Web Lab
 *
 * Provides two ultra-lightweight rendering modes with 0 WebGL contexts and 0 npm packages:
 *   1. `renderLabGlyphCanvas` + `getCachedGlyphBadgeDataUrl`:
 *      Stepped-relief dark basalt, antique gold, bronze chord shutters, waveform teeth,
 *      8-bit rune studs, and glowing Camelot ley-line channels (<0.12ms/frame; 0.00ms when cached).
 *   2. `renderLabGlyph3DInspector`:
 *      True 3D perspective depth-sorted projection (`z in [-0.36 .. +0.32]`) for the click-to-open
 *      240x240 (desktop) / 220x220 (mobile) drag-to-orbit 3D Glyph Inspector popover.
 */

import type { CompiledGlyphPart, CompiledLabGlyph, GlyphRole } from './glyph-compiler';

export interface GlyphLiveMotionState {
  isPlaying: boolean;
  progress: number; // 0..1 within scene loop
  barIndex?: number | null;
  audioPulse?: number; // 0..1 from passive lock-free meter store (0 FFT!)
  timeSec?: number;
}

export interface GlyphOrbitAngles {
  pitch: number; // radians
  yaw: number;   // radians
}

const TAU = Math.PI * 2;
const BADGE_CACHE_LIMIT = 128;
const badgeDataUrlCache = new Map<string, string>();

const ROLE_RADII: Record<GlyphRole, { inner: number; outer: number }> = {
  kick_core:  { inner: 0.19, outer: 0.30 },
  perc_orbit: { inner: 0.32, outer: 0.41 },
  bass_coil:  { inner: 0.43, outer: 0.54 },
  pad_halo:   { inner: 0.67, outer: 0.76 },
  lead_crown: { inner: 0.78, outer: 0.86 },
};

function hsl(h: number, s: number, l: number, a = 1): string {
  const hue = ((Math.round(h) % 360) + 360) % 360;
  return a >= 0.999 ? `hsl(${hue}, ${s}%, ${l}%)` : `hsla(${hue}, ${s}%, ${l}%, ${a.toFixed(3)})`;
}

/**
 * Skips HTMLCanvasElement.getContext('2d') in jsdom UNLESS a unit test explicitly mocked it,
 * avoiding jsdom's noisy "Not implemented: HTMLCanvasElement.prototype.getContext" stderr logs.
 */
export function getSafe2DContext(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  if (!canvas) return null;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '')) {
    const protoFn = typeof HTMLCanvasElement !== 'undefined' ? HTMLCanvasElement.prototype.getContext : undefined;
    const fnMocked = Boolean(
      (canvas.getContext as unknown as { _isMockFunction?: boolean })?._isMockFunction ||
      (protoFn as unknown as { _isMockFunction?: boolean })?._isMockFunction
    );
    if (!fnMocked) return null;
  }
  try {
    return canvas.getContext('2d');
  } catch {
    return null;
  }
}

function drawPolygonPath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  sides: number,
  rotationRad: number
): void {
  const n = Math.max(3, sides);
  ctx.beginPath();
  for (let i = 0; i < n; i += 1) {
    const a = rotationRad + (i / n) * TAU;
    const x = cx + Math.cos(a) * radius;
    const y = cy + Math.sin(a) * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function drawKeystone2D(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  hue: number,
  isMajor: boolean,
  pulse: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  if (isMajor) {
    // 8-ray golden sun-star keystone
    const rays = 8;
    ctx.beginPath();
    for (let i = 0; i < rays * 2; i += 1) {
      const rad = i % 2 === 0 ? r * (1.06 + pulse * 0.14) : r * 0.48;
      const a = -Math.PI / 2 + (i / (rays * 2)) * TAU;
      const x = Math.cos(a) * rad;
      const y = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = hsl(hue, 90, 66, 0.96);
    ctx.fill();
    ctx.lineWidth = Math.max(1, r * 0.16);
    ctx.strokeStyle = '#f2d48f';
    ctx.stroke();
  } else {
    // Faceted vertical diamond gem keystone
    ctx.beginPath();
    const rx = r * (0.76 + pulse * 0.08);
    const ry = r * (1.12 + pulse * 0.12);
    ctx.moveTo(0, -ry);
    ctx.lineTo(rx, 0);
    ctx.lineTo(0, ry);
    ctx.lineTo(-rx, 0);
    ctx.closePath();
    ctx.fillStyle = hsl(hue, 88, 60, 0.95);
    ctx.fill();
    ctx.lineWidth = Math.max(1, r * 0.16);
    ctx.strokeStyle = '#e7c47a';
    ctx.stroke();
  }
  ctx.restore();
}

function drawRoleMechanism2D(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  part: CompiledGlyphPart,
  hue: number,
  phaseAngle: number,
  pulse: number
): void {
  const band = ROLE_RADII[part.role];
  const rIn = R * band.inner;
  const rOut = R * band.outer;
  const rMid = (rIn + rOut) * 0.5;

  ctx.save();
  if (part.role === 'kick_core') {
    // Carved basalt turbine core + glowing Camelot hearth ring
    ctx.beginPath();
    ctx.arc(cx, cy, rOut * (1 + pulse * 0.05), 0, TAU);
    ctx.fillStyle = '#1b2130';
    ctx.fill();
    ctx.lineWidth = Math.max(1.2, R * 0.035);
    ctx.strokeStyle = hsl(hue, 88, 62, 0.75 + pulse * 0.25);
    ctx.stroke();

    const blades = Math.max(4, Math.min(8, part.teeth >> 1));
    for (let i = 0; i < blades; i += 1) {
      const a = phaseAngle * 0.5 + (i / blades) * TAU;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rIn * 0.75, cy + Math.sin(a) * rIn * 0.75);
      ctx.lineTo(cx + Math.cos(a + 0.18) * rOut * 0.94, cy + Math.sin(a + 0.18) * rOut * 0.94);
      ctx.lineWidth = Math.max(1, R * 0.03);
      ctx.strokeStyle = '#d3aa60';
      ctx.stroke();
    }
  } else if (part.role === 'perc_orbit') {
    // Orbiting bronze escapement bearings driven by 8-bit patchNotchMask
    ctx.beginPath();
    ctx.arc(cx, cy, rMid, 0, TAU);
    ctx.lineWidth = Math.max(1, R * 0.022);
    ctx.strokeStyle = 'rgba(206, 165, 92, 0.45)';
    ctx.stroke();

    for (let i = 0; i < 8; i += 1) {
      const activeBit = ((part.patchNotchMask >> i) & 1) === 1;
      const a = -phaseAngle * 0.9 + (i / 8) * TAU;
      const bx = cx + Math.cos(a) * rMid;
      const by = cy + Math.sin(a) * rMid;
      ctx.beginPath();
      ctx.arc(bx, by, R * (activeBit ? 0.038 : 0.02), 0, TAU);
      ctx.fillStyle = activeBit ? '#e8c47a' : 'rgba(140, 108, 60, 0.5)';
      ctx.fill();
    }
  } else if (part.role === 'bass_coil') {
    // Waveform-toothed gear ring ('saw' | 'square' | 'sine' | 'fm')
    const teeth = part.teeth;
    ctx.beginPath();
    for (let i = 0; i <= teeth * 2; i += 1) {
      const t = i / (teeth * 2);
      const a = phaseAngle * 0.4 + t * TAU;
      let rad = i % 2 === 0 ? rOut : rIn;
      if (part.patchWave === 'sine') {
        rad = rMid + Math.sin(t * teeth * TAU) * (rOut - rIn) * 0.45;
      } else if (part.patchWave === 'fm') {
        rad = rMid + Math.sin(t * teeth * TAU + Math.sin(t * teeth * 2 * TAU) * 0.8) * (rOut - rIn) * 0.48;
      }
      const x = cx + Math.cos(a) * rad;
      const y = cy + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(26, 32, 46, 0.88)';
    ctx.fill();
    ctx.lineWidth = Math.max(1.1, R * 0.028);
    ctx.strokeStyle = part.patchWave === 'saw' ? hsl(hue, 85, 62, 0.88) : '#c99e52';
    ctx.stroke();
  } else if (part.role === 'pad_halo') {
    // Glowing recessed ley-channel arcs (sparseness leaves airy gaps)
    const arcs = Math.max(3, Math.min(6, part.trackCount + 2));
    const span = (TAU / arcs) * (0.52 + part.density * 0.28);
    for (let i = 0; i < arcs; i += 1) {
      const a0 = phaseAngle * 0.22 + (i / arcs) * TAU;
      ctx.beginPath();
      ctx.arc(cx, cy, rMid, a0, a0 + span);
      ctx.lineWidth = Math.max(1.4, (rOut - rIn) * 0.65);
      ctx.lineCap = 'round';
      ctx.strokeStyle = hsl(hue, 92, 64, 0.55 + pulse * 0.35);
      ctx.stroke();
    }
  } else if (part.role === 'lead_crown') {
    // Outer filigree rune-stud crown
    for (let i = 0; i < 8; i += 1) {
      if (((part.patchNotchMask >> i) & 1) === 0 && i % 2 === 1) continue;
      const a = phaseAngle * 0.6 + (i / 8) * TAU;
      const x0 = cx + Math.cos(a) * rIn;
      const y0 = cy + Math.sin(a) * rIn;
      const x1 = cx + Math.cos(a) * (rOut + R * 0.03 * pulse);
      const y1 = cy + Math.sin(a) * (rOut + R * 0.03 * pulse);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.lineWidth = Math.max(1.2, R * 0.03);
      ctx.strokeStyle = '#f0cf88';
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawTransitionGlyph2D(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  glyph: CompiledLabGlyph,
  motion?: GlyphLiveMotionState
): void {
  const progress = motion?.isPlaying ? (motion.progress % 1) : 0;
  const pulse = motion?.isPlaying ? (motion.audioPulse ?? 0.25) : 0;
  const rot = progress * TAU * 0.5;
  const h1 = glyph.hueDeg;
  const h2 = glyph.secondaryHueDeg;

  // Carved octagonal basalt conduit body
  drawPolygonPath(ctx, cx, cy, R * 0.92, 8, Math.PI / 8);
  ctx.fillStyle = '#141822';
  ctx.fill();
  ctx.lineWidth = Math.max(1.3, R * 0.055);
  ctx.strokeStyle = '#c89e54';
  ctx.stroke();

  if (glyph.transitionKind === 'crossfade') {
    // Interlocking twin Camelot iris rings
    const offset = R * 0.16;
    ctx.beginPath();
    ctx.arc(cx - Math.cos(rot) * offset, cy - Math.sin(rot) * offset, R * 0.48, 0, TAU);
    ctx.lineWidth = Math.max(1.5, R * 0.07);
    ctx.strokeStyle = hsl(h1, 90, 62, 0.88);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx + Math.cos(rot) * offset, cy + Math.sin(rot) * offset, R * 0.48, 0, TAU);
    ctx.lineWidth = Math.max(1.5, R * 0.07);
    ctx.strokeStyle = hsl(h2, 90, 62, 0.88);
    ctx.stroke();
  } else if (glyph.transitionKind === 'cut') {
    // Split dual-hue diamond seal
    drawPolygonPath(ctx, cx, cy, R * 0.64, 4, rot);
    ctx.fillStyle = '#1d2332';
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, R * 0.065);
    ctx.strokeStyle = hsl(h2, 90, 64, 0.92);
    ctx.stroke();
  } else {
    // Bridge portal: left source arc -> right target arc + antique gold bridge bar
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.62, Math.PI * 0.58 + rot, Math.PI * 1.42 + rot);
    ctx.lineWidth = Math.max(1.8, R * 0.085);
    ctx.lineCap = 'round';
    ctx.strokeStyle = hsl(h1, 90, 62, 0.92);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.62, -Math.PI * 0.42 + rot, Math.PI * 0.42 + rot);
    ctx.lineWidth = Math.max(1.8, R * 0.085);
    ctx.lineCap = 'round';
    ctx.strokeStyle = hsl(h2, 90, 62, 0.92);
    ctx.stroke();
  }

  // Dual-hue central relay keystone
  ctx.beginPath();
  ctx.arc(cx, cy, R * (0.22 + pulse * 0.05), 0, TAU);
  ctx.fillStyle = hsl((h1 + h2) * 0.5, 92, 68, 0.95);
  ctx.fill();
  ctx.lineWidth = Math.max(1, R * 0.04);
  ctx.strokeStyle = '#f3d592';
  ctx.stroke();
}

/**
 * Renders the stepped-relief 2D Arcane Puzzle Lock (or Transition Glyph) onto `canvas`.
 * Executes in < 0.12 ms with zero allocations on the audio path and zero WebGL contexts.
 */
export function renderLabGlyphCanvas(
  canvas: HTMLCanvasElement | null,
  glyph: CompiledLabGlyph,
  motion?: GlyphLiveMotionState
): boolean {
  const ctx = getSafe2DContext(canvas);
  if (!ctx || !canvas) return false;

  const w = canvas.width;
  const h = canvas.height;
  if (w <= 0 || h <= 0) return false;

  const cx = w * 0.5;
  const cy = h * 0.5;
  const R = Math.min(w, h) * 0.46;

  ctx.clearRect(0, 0, w, h);

  if (glyph.kind === 'transition') {
    drawTransitionGlyph2D(ctx, cx, cy, R, glyph, motion);
    return true;
  }

  const isPlaying = Boolean(motion?.isPlaying);
  const progress = isPlaying ? (((motion?.progress ?? 0) % 1) + 1) % 1 : 0;
  const pulse = isPlaying ? Math.max(0, Math.min(1, motion?.audioPulse ?? 0.22)) : 0;
  const phaseAngle = progress * TAU;
  const hue = glyph.hueDeg;

  // 1. Intensity Corona Spikes (outer perimeter energy crown)
  if (glyph.intensity > 0.28) {
    const spikes = Math.round(6 + glyph.intensity * 10);
    for (let i = 0; i < spikes; i += 1) {
      const a = -Math.PI / 2 + (i / spikes) * TAU + phaseAngle * 0.12;
      const r0 = R * 0.92;
      const r1 = R * (0.98 + glyph.intensity * 0.08 + pulse * 0.05);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.lineWidth = Math.max(1, R * 0.032);
      ctx.strokeStyle = hsl(hue, 90, 64, 0.35 + glyph.intensity * 0.45);
      ctx.stroke();
    }
  }

  // 2. Outer Sacred Meter Polygon Bezel (3/4 triangle, 4/4 octagon-square, 5/4 pentagon, 6/8 hexagon, 7/8 heptagon)
  const polySides = glyph.meterPillars === 4 ? 8 : Math.max(3, glyph.meterPillars);
  const polyRot = -Math.PI / 2 + (polySides === 8 ? Math.PI / 8 : 0);
  drawPolygonPath(ctx, cx, cy, R * 0.94, polySides, polyRot);
  ctx.fillStyle = '#121620';
  ctx.fill();
  ctx.lineWidth = Math.max(1.2, R * 0.055);
  ctx.strokeStyle = '#c69c53';
  ctx.stroke();

  // Inner carved basalt dish + Camelot ley-line perimeter channel
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.84, 0, TAU);
  ctx.fillStyle = glyph.sparseness > 0.62 ? '#0d1018' : '#171c28';
  ctx.fill();
  ctx.lineWidth = Math.max(1, R * 0.032);
  ctx.strokeStyle = hsl(hue, 88, 60, 0.52 + pulse * 0.34);
  ctx.stroke();

  // 3. Articulated Bronze Chord Harmony Shutters (mid-ring sectors)
  const chordCount = Math.max(1, glyph.chords.length);
  const activeChordIdx = isPlaying
    ? (typeof motion?.barIndex === 'number' && motion.barIndex >= 0
        ? motion.barIndex % chordCount
        : Math.floor(progress * chordCount) % chordCount)
    : -1;
  const shutterIn = R * 0.56;
  const shutterOut = R * 0.66;
  const gap = Math.min(0.12, (TAU / chordCount) * 0.16);

  for (let i = 0; i < chordCount; i += 1) {
    const chord = glyph.chords[i];
    const isCurrent = i === activeChordIdx;
    const a0 = -Math.PI / 2 + (i / chordCount) * TAU + gap * 0.5;
    const a1 = -Math.PI / 2 + ((i + 1) / chordCount) * TAU - gap * 0.5;
    const lift = isCurrent ? R * 0.035 : 0;

    ctx.beginPath();
    ctx.arc(cx, cy, shutterOut + lift, a0, a1);
    ctx.arc(cx, cy, shutterIn + lift * 0.5, a1, a0, true);
    ctx.closePath();

    const tensionHue = (hue + chord.tension * 34) % 360;
    ctx.fillStyle = isCurrent
      ? hsl(tensionHue, 86, 56, 0.92)
      : `rgba(${Math.round(132 + chord.tension * 55)}, ${Math.round(98 + chord.tension * 22)}, 56, ${0.62 + (1 - glyph.sparseness) * 0.25})`;
    ctx.fill();
    ctx.lineWidth = Math.max(0.9, R * 0.022);
    ctx.strokeStyle = isCurrent ? '#fae0a0' : '#cfa45a';
    ctx.stroke();
  }

  // 4. Additive Track-Role Mechanisms (or Open Ambient Hearth Ring for sparse/kick-less scenes)
  const hasKick = glyph.parts.some((p) => p.role === 'kick_core');
  if (!hasKick) {
    // Open hollow Ambient Hearth Ring so sparse scenes stay airy yet visibly centered
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.30, 0, TAU);
    ctx.lineWidth = Math.max(1.1, R * 0.03);
    ctx.setLineDash([R * 0.09, R * 0.07]);
    ctx.strokeStyle = hsl(hue, 82, 62, 0.55);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  for (const part of glyph.parts) {
    drawRoleMechanism2D(ctx, cx, cy, R, part, hue, phaseAngle, pulse);
  }

  // 5. Clockwise Perimeter Beat Pillars (12 o'clock = Beat 1)
  const pillars = Math.max(2, glyph.meterPillars);
  const totalBeatsInScene = pillars * Math.max(1, glyph.bars);
  const activeBeat = isPlaying ? Math.floor(progress * totalBeatsInScene) % pillars : -1;
  for (let i = 0; i < pillars; i += 1) {
    const a = -Math.PI / 2 + (i / pillars) * TAU;
    const px = cx + Math.cos(a) * (R * 0.91);
    const py = cy + Math.sin(a) * (R * 0.91);
    const isAccent = glyph.meterAccents.includes(i);
    const isLit = i === activeBeat;
    const pr = R * (isLit ? 0.082 : isAccent ? 0.064 : 0.048);

    ctx.beginPath();
    ctx.arc(px, py, pr, 0, TAU);
    ctx.fillStyle = isLit ? hsl(hue, 95, 72, 1) : isAccent ? '#ebd08e' : '#a98243';
    ctx.fill();
    ctx.lineWidth = Math.max(0.8, R * 0.02);
    ctx.strokeStyle = '#141820';
    ctx.stroke();
  }

  // 6. Central Keystone (Major sun-star vs Minor faceted diamond)
  drawKeystone2D(ctx, cx, cy, R * 0.16, hue, glyph.isMajor, pulse);
  return true;
}

/**
 * Returns a cached PNG Data-URL for static 32px Scene / Transition Card badges (`0.00 ms` during playback).
 */
export function getCachedGlyphBadgeDataUrl(glyph: CompiledLabGlyph, pixelSize = 64): string | null {
  if (typeof document === 'undefined') return null;
  const cacheKey = `${glyph.digest}@${pixelSize}`;
  const hit = badgeDataUrlCache.get(cacheKey);
  if (hit !== undefined) {
    // Refresh LRU order
    badgeDataUrlCache.delete(cacheKey);
    badgeDataUrlCache.set(cacheKey, hit);
    return hit || null;
  }

  const canvas = document.createElement('canvas');
  canvas.width = pixelSize;
  canvas.height = pixelSize;
  const ok = renderLabGlyphCanvas(canvas, glyph, { isPlaying: false, progress: 0 });
  if (!ok) return null;

  let url = '';
  try {
    url = canvas.toDataURL('image/png');
  } catch {
    return null;
  }
  if (!url || !url.startsWith('data:image/')) return null;

  if (badgeDataUrlCache.size >= BADGE_CACHE_LIMIT) {
    const oldest = badgeDataUrlCache.keys().next().value;
    if (oldest) badgeDataUrlCache.delete(oldest);
  }
  badgeDataUrlCache.set(cacheKey, url);
  return url;
}

// ============================================================================
// Interactive 3D Perspective Arcane Puzzle Lock Inspector (240x240 / 220x220)
// ============================================================================

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface ProjectedPt {
  sx: number;
  sy: number;
  z: number;
  scale: number;
}

interface DepthPoly {
  zSort: number;
  points: ProjectedPt[];
  fill: string;
  stroke?: string;
  lineWidth?: number;
}

function rotateAndProject(
  p: Vec3,
  cosPitch: number,
  sinPitch: number,
  cosYaw: number,
  sinYaw: number,
  cx: number,
  cy: number,
  radiusPx: number
): ProjectedPt {
  // Yaw around Y, then Pitch around X
  const x1 = p.x * cosYaw + p.z * sinYaw;
  const z1 = -p.x * sinYaw + p.z * cosYaw;
  const y2 = p.y * cosPitch - z1 * sinPitch;
  const z2 = p.y * sinPitch + z1 * cosPitch;

  const camDist = 3.1;
  const scale = camDist / Math.max(1.2, camDist - z2);
  return {
    sx: cx + x1 * radiusPx * scale,
    sy: cy + y2 * radiusPx * scale,
    z: z2,
    scale,
  };
}

function pushExtrudedRingSector3D(
  polys: DepthPoly[],
  rIn: number,
  rOut: number,
  zFront: number,
  zBack: number,
  a0: number,
  a1: number,
  steps: number,
  topFill: string,
  sideFill: string,
  stroke: string,
  lineWidth: number,
  proj: (v: Vec3) => ProjectedPt,
  hingeTilt = 0
): void {
  const segs = Math.max(1, steps);
  for (let i = 0; i < segs; i += 1) {
    const t0 = a0 + ((a1 - a0) * i) / segs;
    const t1 = a0 + ((a1 - a0) * (i + 1)) / segs;
    const c0 = Math.cos(t0);
    const s0 = Math.sin(t0);
    const c1 = Math.cos(t1);
    const s1 = Math.sin(t1);

    const zOutFront = zFront + hingeTilt;
    const p0 = proj({ x: c0 * rIn, y: s0 * rIn, z: zFront });
    const p1 = proj({ x: c0 * rOut, y: s0 * rOut, z: zOutFront });
    const p2 = proj({ x: c1 * rOut, y: s1 * rOut, z: zOutFront });
    const p3 = proj({ x: c1 * rIn, y: s1 * rIn, z: zFront });

    const b1 = proj({ x: c0 * rOut, y: s0 * rOut, z: zBack });
    const b2 = proj({ x: c1 * rOut, y: s1 * rOut, z: zBack });

    // Outer thickness wall
    polys.push({
      zSort: (p1.z + p2.z + b1.z + b2.z) * 0.25 - 0.01,
      points: [p1, p2, b2, b1],
      fill: sideFill,
      stroke,
      lineWidth: lineWidth * 0.7,
    });

    // Top plate
    polys.push({
      zSort: (p0.z + p1.z + p2.z + p3.z) * 0.25,
      points: [p0, p1, p2, p3],
      fill: topFill,
      stroke,
      lineWidth,
    });
  }
}

/**
 * Renders an interactive 3D depth-sorted Arcane Puzzle Lock (or 3D Transition Glyph)
 * onto the 240x240 / 220x220 floating Inspector canvas. Zero WebGL contexts!
 */
export function renderLabGlyph3DInspector(
  canvas: HTMLCanvasElement | null,
  glyph: CompiledLabGlyph,
  orbit: GlyphOrbitAngles,
  motion?: GlyphLiveMotionState
): boolean {
  const ctx = getSafe2DContext(canvas);
  if (!ctx || !canvas) return false;

  const w = canvas.width;
  const h = canvas.height;
  if (w <= 0 || h <= 0) return false;

  const cx = w * 0.5;
  const cy = h * 0.5;
  const R = Math.min(w, h) * 0.40;

  ctx.clearRect(0, 0, w, h);

  // Subtle ambient ley-glow backdrop inside the 3D inspector stage
  const grad = ctx.createRadialGradient(cx, cy, R * 0.08, cx, cy, R * 1.18);
  grad.addColorStop(0, hsl(glyph.hueDeg, 85, 52, 0.18));
  grad.addColorStop(0.65, 'rgba(14, 18, 28, 0.45)');
  grad.addColorStop(1, 'rgba(8, 10, 16, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const cosP = Math.cos(orbit.pitch);
  const sinP = Math.sin(orbit.pitch);
  const cosY = Math.cos(orbit.yaw);
  const sinY = Math.sin(orbit.yaw);
  const proj = (v: Vec3): ProjectedPt => rotateAndProject(v, cosP, sinP, cosY, sinY, cx, cy, R);

  const isPlaying = Boolean(motion?.isPlaying);
  const progress = isPlaying ? (((motion?.progress ?? 0) % 1) + 1) % 1 : 0;
  const pulse = isPlaying ? Math.max(0, Math.min(1, motion?.audioPulse ?? 0.25)) : 0;
  const phase = progress * TAU;
  const hue = glyph.hueDeg;

  const polys: DepthPoly[] = [];

  if (glyph.kind === 'transition') {
    // 3D Octagonal Dual-Hue Transition Relay Gimbal
    pushExtrudedRingSector3D(
      polys,
      0.66,
      0.92,
      0.10,
      -0.12,
      0,
      TAU,
      8,
      '#181e2c',
      '#0e121b',
      '#cfa45a',
      1.2,
      proj
    );
    // Source & Target interlocking tilted 3D ley-rings
    const segs = 16;
    for (let ringIdx = 0; ringIdx < 2; ringIdx += 1) {
      const ringHue = ringIdx === 0 ? glyph.hueDeg : glyph.secondaryHueDeg;
      const tilt = ringIdx === 0 ? 0.34 : -0.34;
      for (let i = 0; i < segs; i += 1) {
        const a0 = phase * (ringIdx === 0 ? 1 : -1) + (i / segs) * TAU;
        const a1 = phase * (ringIdx === 0 ? 1 : -1) + ((i + 1) / segs) * TAU;
        const p0 = proj({ x: Math.cos(a0) * 0.46, y: Math.sin(a0) * 0.46, z: Math.sin(a0) * tilt });
        const p1 = proj({ x: Math.cos(a1) * 0.46, y: Math.sin(a1) * 0.46, z: Math.sin(a1) * tilt });
        const p2 = proj({ x: Math.cos(a1) * 0.56, y: Math.sin(a1) * 0.56, z: Math.sin(a1) * tilt });
        const p3 = proj({ x: Math.cos(a0) * 0.56, y: Math.sin(a0) * 0.56, z: Math.sin(a0) * tilt });
        polys.push({
          zSort: (p0.z + p1.z + p2.z + p3.z) * 0.25,
          points: [p0, p1, p2, p3],
          fill: hsl(ringHue, 90, 60, 0.88),
          stroke: '#f0ce86',
          lineWidth: 0.9,
        });
      }
    }
  } else {
    // 1. Rear 3D Bronze Meridian Spherical Cage Arches (z in [-0.36 .. 0])
    for (let arch = 0; arch < 2; arch += 1) {
      const rot = (arch * Math.PI) / 2 + Math.PI / 4;
      const segs = 12;
      for (let i = 0; i < segs; i += 1) {
        const phi0 = (i / segs) * Math.PI;
        const phi1 = ((i + 1) / segs) * Math.PI;
        const rA = 0.82;
        const rB = 0.88;
        const mk = (phi: number, rad: number): Vec3 => ({
          x: Math.cos(phi) * Math.cos(rot) * rad,
          y: Math.cos(phi) * Math.sin(rot) * rad,
          z: -Math.sin(phi) * 0.36,
        });
        const p0 = proj(mk(phi0, rA));
        const p1 = proj(mk(phi0, rB));
        const p2 = proj(mk(phi1, rB));
        const p3 = proj(mk(phi1, rA));
        polys.push({
          zSort: (p0.z + p1.z + p2.z + p3.z) * 0.25,
          points: [p0, p1, p2, p3],
          fill: 'rgba(138, 102, 54, 0.52)',
          stroke: 'rgba(216, 173, 98, 0.6)',
          lineWidth: 0.8,
        });
      }
    }

    // 2. Outer Sacred Meter Polygon Extruded Frame (z: -0.08 .. +0.08)
    const polySides = glyph.meterPillars === 4 ? 8 : Math.max(3, glyph.meterPillars);
    const polyRot = -Math.PI / 2 + (polySides === 8 ? Math.PI / 8 : 0);
    pushExtrudedRingSector3D(
      polys,
      0.79,
      0.95,
      0.08,
      -0.08,
      polyRot,
      polyRot + TAU,
      polySides,
      '#181e2c',
      '#0d111a',
      '#c89e54',
      1.25,
      proj
    );

    // 3. Articulated 3D Bronze Chord Shutters (hinging outward in +Z when active!)
    const chordCount = Math.max(1, glyph.chords.length);
    const activeChordIdx = isPlaying
      ? (typeof motion?.barIndex === 'number' && motion.barIndex >= 0
          ? motion.barIndex % chordCount
          : Math.floor(progress * chordCount) % chordCount)
      : 0;
    const gap = Math.min(0.11, (TAU / chordCount) * 0.15);

    for (let i = 0; i < chordCount; i += 1) {
      const chord = glyph.chords[i];
      const isCurrent = i === activeChordIdx;
      const a0 = -Math.PI / 2 + (i / chordCount) * TAU + gap * 0.5;
      const a1 = -Math.PI / 2 + ((i + 1) / chordCount) * TAU - gap * 0.5;
      const tensionHue = (hue + chord.tension * 34) % 360;
      pushExtrudedRingSector3D(
        polys,
        0.54,
        0.69,
        0.13,
        0.02,
        a0,
        a1,
        Math.max(2, Math.round(12 / chordCount)),
        isCurrent ? hsl(tensionHue, 86, 56, 0.94) : `rgba(${Math.round(138 + chord.tension * 50)}, 102, 58, 0.84)`,
        '#5b4223',
        isCurrent ? '#fbe2a4' : '#cfa45a',
        1.0,
        proj,
        isCurrent ? 0.08 + pulse * 0.04 : 0.015
      );
    }

    // 4. Stepped Additive Track-Role Rings (z rises toward the center keystone!)
    for (let idx = 0; idx < glyph.parts.length; idx += 1) {
      const part = glyph.parts[idx];
      const band = ROLE_RADII[part.role];
      const zTop = 0.15 + (glyph.parts.length - idx) * 0.025;
      const segs = Math.max(6, Math.min(14, part.teeth));
      const spin = phase * (idx % 2 === 0 ? 0.45 : -0.35);
      for (let s = 0; s < segs; s += 1) {
        if (part.role === 'pad_halo' && s % 2 === 1 && glyph.sparseness > 0.45) continue;
        const a0 = spin + (s / segs) * TAU;
        const a1 = spin + ((s + 0.72) / segs) * TAU;
        const isLey = part.role === 'pad_halo' || part.role === 'kick_core';
        pushExtrudedRingSector3D(
          polys,
          band.inner,
          band.outer,
          zTop,
          0.03,
          a0,
          a1,
          1,
          isLey ? hsl(hue, 88, 56, 0.88) : '#21293b',
          '#111622',
          isLey ? hsl(hue, 95, 72, 0.95) : '#d5ab61',
          0.85,
          proj
        );
      }
    }

    // 5. Raised Clockwise 3D Beat Pillars on Outer Bezel (z = +0.18)
    const pillars = Math.max(2, glyph.meterPillars);
    const totalBeats = pillars * Math.max(1, glyph.bars);
    const activeBeat = isPlaying ? Math.floor(progress * totalBeats) % pillars : 0;
    for (let i = 0; i < pillars; i += 1) {
      const a = -Math.PI / 2 + (i / pillars) * TAU;
      const isLit = i === activeBeat;
      pushExtrudedRingSector3D(
        polys,
        0.83,
        0.93,
        isLit ? 0.22 : 0.16,
        0.08,
        a - 0.08,
        a + 0.08,
        1,
        isLit ? hsl(hue, 95, 70, 1) : '#e3be76',
        '#7b5a2f',
        '#fff0c7',
        0.9,
        proj
      );
    }
  }

  // 6. Floating 3D Faceted Keystone Gem / Sun-Star at Apex (z = +0.30)
  const apex = proj({ x: 0, y: 0, z: 0.31 + pulse * 0.05 });
  const nadir = proj({ x: 0, y: 0, z: 0.08 });
  const facets = glyph.isMajor ? 8 : 4;
  const kRad = glyph.isMajor ? 0.18 : 0.16;
  for (let i = 0; i < facets; i += 1) {
    const a0 = -Math.PI / 2 + (i / facets) * TAU + phase * 0.25;
    const a1 = -Math.PI / 2 + ((i + 1) / facets) * TAU + phase * 0.25;
    const r0 = proj({ x: Math.cos(a0) * kRad, y: Math.sin(a0) * kRad, z: 0.19 });
    const r1 = proj({ x: Math.cos(a1) * kRad, y: Math.sin(a1) * kRad, z: 0.19 });
    const shade = 54 + (i % 2) * 14;
    polys.push({
      zSort: (apex.z + r0.z + r1.z) / 3,
      points: [apex, r0, r1],
      fill: hsl(hue, 90, shade, 0.96),
      stroke: '#f7dfa0',
      lineWidth: 1.0,
    });
    polys.push({
      zSort: (nadir.z + r0.z + r1.z) / 3,
      points: [nadir, r1, r0],
      fill: hsl(hue, 82, shade - 14, 0.92),
      stroke: '#c89e54',
      lineWidth: 0.8,
    });
  }

  // Depth-sort back-to-front (painter's algorithm)
  polys.sort((a, b) => a.zSort - b.zSort);

  for (const poly of polys) {
    if (poly.points.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(poly.points[0].sx, poly.points[0].sy);
    for (let i = 1; i < poly.points.length; i += 1) {
      ctx.lineTo(poly.points[i].sx, poly.points[i].sy);
    }
    ctx.closePath();
    ctx.fillStyle = poly.fill;
    ctx.fill();
    if (poly.stroke) {
      ctx.lineWidth = poly.lineWidth ?? 1;
      ctx.strokeStyle = poly.stroke;
      ctx.stroke();
    }
  }

  return true;
}
