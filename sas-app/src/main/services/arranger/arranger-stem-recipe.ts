/**
 * The arranger stem recipe tag (S-054): bit-honest (fader-neutral, no normalization, no limiter, trim-to-ceiling),
 * pan-neutral, cyclic steady-state (cyclic-stem.ts), one scene loop long at the device rate, pre panel-bus.
 *
 * S-591C: the music-DB render path that used it (the cloud push, the StemResolver, ArrangementPrep) is gone; the
 * MIR evaluation render (mir/eval-render.ts) still tags its honest stems with it.
 */
import { CYCLIC_STEM_VERSION } from '../cyclic-stem';

/**
 * Tag on every arranger-recipe cache row (`layer_stems.render_recipe`), so a stem of any other recipe (a
 * normalized export stem, a cold pre-S-054 push stem) is never taken for one.
 */
export const ARRANGER_STEM_RECIPE = `arranger/bit-honest+cyclic-v${CYCLIC_STEM_VERSION}`;
