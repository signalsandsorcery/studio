# loop-cycle — the bar-loop golden fixture (brain-0.19.0)

One arrangement carried through the WHOLE cycle, so every stage is pinned to
the same bytes:

| File | Stage | Written by / asserted by |
|---|---|---|
| `manifest.json` | bounce + push (bundle/0, as the desktop push emits it) | hand-written input |
| `matrix.json` | the LLM's response (sections + grid + loops, incl. rule violations) | hand-written input |
| `contract.json` | the brain's lowering (loops, harmonic-hold mirrors, repairs, seam fills) | `generator/src/__tests__/loop-cycle.test.ts` |
| `clips.json` | the Ableton export plan (tracks, clips, cue points, renderedOnly) | `sas-app/src/main/services/arranger/__tests__/ableton-mix-export-cycle.test.ts` |

Consumers that only READ: `sas-gateway/tests/test_arranger_loop_cycle.py`
(manifest validation, the vendored brain bundle, the render compiler vs the
clip plan bar-for-bar, and — with a staged `sas-audio-tool` — sample-for-sample)
and `sas-ableton-extension/src/plan-arrangement-cycle.test.ts` (Live import).

Regenerate after an intentional change, in order:

```bash
cd sas-arranger/packages/generator && UPDATE_GOLDEN=1 npx vitest run loop-cycle
cd sas-app && UPDATE_GOLDEN=1 npx jest --forceExit ableton-mix-export-cycle
```
