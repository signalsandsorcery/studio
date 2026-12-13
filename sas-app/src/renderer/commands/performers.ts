/**
 * The two performers (S-390). Both hand `perform()` a `Stage`; the command's own handler runs identically under
 * either, so `instant` and `narrated` reach the same end state.
 *  - `instant` (user gestures, shortcuts, tests): every step, animation and pause completes at once.
 *  - `narrated` (agents): the cursor glides to each step's element and highlights it (200–600 ms per step), an
 *    animation runs over its duration, a pause waits, a park keeps the cursor on the element.
 */
import type { UiPerformance } from '../../shared/ui-commands/catalogue';
import type { UiRect } from '../../shared/ui-commands/protocol';
import type { CursorStore } from './cursor';
import type { Stage } from './types';

/** Shortest and longest glide of the narrated cursor per step (design C: 200–600 ms). */
export const NARRATED_STEP_MIN_MS = 200;
export const NARRATED_STEP_MAX_MS = 600;
/** Glide speed: px per ms on top of the minimum (a long hop takes longer, capped at the maximum). */
const GLIDE_PX_PER_MS = 2;
/** Animation frame interval. */
const FRAME_MS = 16;

export interface PerformerClock {
  sleep(ms: number): Promise<void>;
}

export const realClock: PerformerClock = {
  sleep: (ms: number): Promise<void> => new Promise((resolve: () => void) => setTimeout(resolve, ms)),
};

export interface Performer {
  readonly performance: UiPerformance;
  createStage(actorLabel: string | null): Stage & { finish(): void };
}

function rectOf(el: Element | null): UiRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/** The glide time from the cursor's position to (x, y), within the 200–600 ms band. */
export function glideMsFor(fromX: number, fromY: number, toX: number, toY: number): number {
  const dist = Math.hypot(toX - fromX, toY - fromY);
  return Math.round(Math.min(NARRATED_STEP_MAX_MS, Math.max(NARRATED_STEP_MIN_MS, NARRATED_STEP_MIN_MS + dist / GLIDE_PX_PER_MS)));
}

export function createInstantPerformer(): Performer {
  return {
    performance: 'instant',
    createStage(): Stage & { finish(): void } {
      const steps: string[] = [];
      return {
        narrated: false,
        steps,
        step: async (label: string): Promise<void> => {
          steps.push(label);
        },
        animate: async (_ms: number, frame: (t: number) => void): Promise<void> => {
          frame(1);
        },
        pause: async (): Promise<void> => undefined,
        park: async <T>(label: string, _el: Element | null, until: () => Promise<T>): Promise<T> => {
          steps.push(label);
          return until();
        },
        finish: (): void => undefined,
      };
    },
  };
}

export function createNarratedPerformer(cursor: CursorStore, clock: PerformerClock = realClock): Performer {
  return {
    performance: 'narrated',
    createStage(actorLabel: string | null): Stage & { finish(): void } {
      const steps: string[] = [];
      const step = async (label: string, el: Element | null): Promise<void> => {
        steps.push(label);
        const rect = rectOf(el);
        const from = cursor.get();
        const x = rect ? rect.x + rect.width / 2 : from.x;
        const y = rect ? rect.y + rect.height / 2 : from.y;
        const glideMs = from.visible ? glideMsFor(from.x, from.y, x, y) : NARRATED_STEP_MIN_MS;
        cursor.set({ visible: true, x, y, glideMs, label, highlight: rect, actor: actorLabel, parked: false });
        await clock.sleep(glideMs);
      };
      return {
        narrated: true,
        steps,
        step,
        animate: async (durationMs: number, frame: (t: number) => void): Promise<void> => {
          const frames = Math.max(1, Math.round(durationMs / FRAME_MS));
          frame(0);
          for (let i = 1; i <= frames; i++) {
            await clock.sleep(durationMs / frames);
            frame(i / frames);
          }
        },
        pause: (ms: number): Promise<void> => clock.sleep(ms),
        park: async <T>(label: string, el: Element | null, until: () => Promise<T>): Promise<T> => {
          await step(label, el);
          cursor.set({ parked: true });
          try {
            return await until();
          } finally {
            cursor.set({ parked: false });
          }
        },
        finish: (): void => cursor.hide(),
      };
    },
  };
}
