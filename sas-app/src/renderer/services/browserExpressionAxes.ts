// Pure-TS Runepact ExpressionAxes (energy/density/tension 0..1) and occupancyWindows validator.

export interface ExpressionAxes {
  readonly energy: number;
  readonly density: number;
  readonly tension: number;
}

export interface OccupancyWindow {
  readonly startTick: number;
  readonly endTick: number;
  readonly voiceId: string;
  readonly energy: number;
}

export interface ExpressionValidationResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail?: string;
}

function isUnitRange(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
}

export function validateExpressionAxes(axes: unknown): ExpressionValidationResult {
  if (!axes || typeof axes !== 'object') {
    return { ok: false, code: 'INVALID_EXPRESSION_AXES', detail: 'axes must be an object' };
  }
  const a = axes as Record<string, unknown>;
  for (const key of ['energy', 'density', 'tension'] as const) {
    if (!isUnitRange(a[key])) {
      return {
        ok: false,
        code: 'EXPRESSION_AXIS_OUT_OF_RANGE',
        detail: `${key} must be finite in [0, 1]`,
      };
    }
  }
  return { ok: true, code: null };
}

export function validateOccupancyWindows(windows: unknown): ExpressionValidationResult {
  if (!Array.isArray(windows)) {
    return { ok: false, code: 'INVALID_OCCUPANCY_WINDOWS', detail: 'windows must be an array' };
  }
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i] as Record<string, unknown> | null;
    if (!w || typeof w !== 'object') {
      return { ok: false, code: 'INVALID_OCCUPANCY_WINDOW', detail: `window[${i}] must be an object` };
    }
    const { startTick, endTick, voiceId, energy } = w;
    if (typeof startTick !== 'number' || !Number.isInteger(startTick) || startTick < 0) {
      return { ok: false, code: 'INVALID_OCCUPANCY_START_TICK', detail: `window[${i}].startTick` };
    }
    if (typeof endTick !== 'number' || !Number.isInteger(endTick) || endTick <= startTick) {
      return { ok: false, code: 'INVALID_OCCUPANCY_END_TICK', detail: `window[${i}].endTick` };
    }
    if (typeof voiceId !== 'string' || voiceId.trim().length === 0) {
      return { ok: false, code: 'INVALID_OCCUPANCY_VOICE_ID', detail: `window[${i}].voiceId` };
    }
    if (!isUnitRange(energy)) {
      return { ok: false, code: 'OCCUPANCY_ENERGY_OUT_OF_RANGE', detail: `window[${i}].energy` };
    }
  }
  return { ok: true, code: null };
}

export function roundTripExpressionAxes(
  axes: ExpressionAxes,
  occupancyWindows: readonly OccupancyWindow[],
): { ok: boolean; axes: ExpressionAxes; occupancyWindows: OccupancyWindow[]; code: string | null } {
  const axesRes = validateExpressionAxes(axes);
  if (!axesRes.ok) {
    return { ok: false, axes, occupancyWindows: [...occupancyWindows], code: axesRes.code };
  }
  const winRes = validateOccupancyWindows(occupancyWindows);
  if (!winRes.ok) {
    return { ok: false, axes, occupancyWindows: [...occupancyWindows], code: winRes.code };
  }
  const json = JSON.stringify({ axes, occupancyWindows });
  const parsed = JSON.parse(json) as { axes: ExpressionAxes; occupancyWindows: OccupancyWindow[] };
  return {
    ok: true,
    axes: parsed.axes,
    occupancyWindows: parsed.occupancyWindows,
    code: null,
  };
}
