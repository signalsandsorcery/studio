# P4 Deep‑Dive — The AI Bridge: What Flows Are Possible

> **Question this answers:** if we connect S&S's agent + tool surface to Ableton's Live Object Model, *what interaction flows actually become possible* — and which are impossible?
> **Researched/grounded:** 2026‑06‑03, against current Ableton sources + this repo's real tool/event surface.

---

## 0. The mental model: three axes define the whole space

Every possible flow is a point in a 3‑axis space. Pin a value on each axis and you've described one concrete integration.

### Axis 1 — Where is the brain? (who decides what gets made)

| Model | Brain | Live's role | S&S's role | Maps to |
|---|---|---|---|---|
| **A. S&S‑brain** | S&S's LLM agent / ToolRegistry | a **target + context source** | the decider | S&S chat: *"add a bass to my Ableton set"* |
| **B. Live‑brain** | an agent on the Live side (M4L‑Node, or an external MCP client like Claude Desktop) | the decider's host | a **tool / MCP server** it calls | Producer‑Pal pattern; S&S already runs an MCP server on `:19100` |
| **C. No brain (deterministic)** | the user, clicking | button host | button host | *"Send scene to Live"*, transport mirror |

> **The cleanest architecture (recommended): collapse A and B onto one surface.** S&S already routes CLI, MCP, chat‑plugin, and the Push bridge through **one `ToolRegistry`**. Treat "Live" as just another surface on that registry:
> - **A‑style:** register `live_*` read/write tools (`live_read_set`, `live_create_clip`, `live_fire_scene`, …) *into* S&S's ToolRegistry. The S&S agent then drives Live exactly like it drives its own decks — no new brain.
> - **B‑style:** the existing S&S MCP server (`:19100`) is *already* the tool surface a Live‑side agent calls. Nothing new to build on the S&S side; only a Live‑side client.
>
> Same chokepoint, two entry doors. This is consistent with the repo's "agent‑facing tool discovery is a SINGLE surface" rule.

### Axis 2 — Which way does content/control move?

1. **Content → Live** (S&S generates, places it in the Set)
2. **Context ← Live** (read the Set so generation *fits* it — the differentiator)
3. **Control/transport sync** (perform both at once)
4. **State mirroring** (observe one app, reflect in the other)

### Axis 3 — Timing (this picks your transport for you)

| Timing | What it needs | Transport that can do it |
|---|---|---|
| **One‑shot** (generate → place, user‑triggered) | a single request/response | **Extensions SDK** ✅, AbletonOSC ✅, M4L ✅ |
| **Continuous observe / live** (mirror, perform, react to playhead) | resident process + event subscription | **AbletonOSC** ✅, **M4L** ✅ — **Extensions SDK ❌** (one‑shot, no events) |

…crossed with **S&S's own two tiers** (from the deck/Push work):

| S&S tier | Examples | Bridge implication |
|---|---|---|
| **⚡ instant** | `scene_activate`, `dsl_track_mute/volume`, `dsl_set_tempo`, `dsl_play/stop`, `dsl_shuffle_preset` | fire‑and‑forget; safe to live‑map to Live controls |
| **⏳ render (async)** | `dsl_generate_midi`, `compose_scene`, `create_transition` | returns a **`jobId`**, takes seconds, **holds a global render lock** → the Live‑side UX must be **fire → poll `/jobs/:id/wait` → place**, never synchronous; only one render at a time |

---

## 1. The flow catalog

Each flow: the user story, the concrete data path (real S&S tool/event names), the transport(s) that support it, and what S&S already provides. Grouped by Axis‑2 direction.

### Group I — Generate‑into‑Live (the core loop) · brain A or B · one‑shot

**F1 — Contract‑aware part generation** ⭐ *the flagship*
> *"Add a bassline that fits this Set."* / In S&S chat: *"put a bass in my Ableton project."*
- **Path:** read Live `song.tempo` + scale + existing clip notes → build an S&S **contract** `{bpm, key:{tonic,mode}, chords[], genre}` (or just `{bpm, key, prompt}` and let S&S generate the contract) → `POST :7655 execute dsl_generate_midi` → `{jobId}` → poll `/jobs/:id/wait` → notes `[{pitch,startBeat,durationBeats,velocity}]` → create a Live MIDI track + clip → `clip.add_new_notes`.
- **Why it's the differentiator:** S&S already has the **key/chord‑compatibility** system — the generated part *fits the user's existing project*, not a generic loop. (See §2.)
- **Transports:** all three. **S&S has:** `dsl_generate_midi`, contract services, async jobs.

**F2 — Fill an empty clip slot with a role**
> *Right‑click an empty Session slot → "S&S: generate drums here."*
- Same as F1, scoped to the selected `clip_slot`; target track/role inferred from context. **Transports:** all three.

**F3 — N variations of an existing clip**
> *"Give me 4 variations of this clip."*
- **Path:** read selected `clip.get_notes` → send as seed to S&S re‑generation → S&S returns N variants → create N clips down the Session column (or consecutive Arrangement regions). **Transports:** all three. **S&S has:** MIDI gen + the notes‑in path.

**F4 — Whole section in one shot**
> *"Generate a lo‑fi section: drums, bass, keys."*
- **Path:** `compose_scene` (async) → multi‑track result → materialize **N Live MIDI tracks** + clips at the Set tempo. **Transports:** all three (one‑shot). **S&S has:** `compose_scene` workflow.

**F5 — Generate with *S&S's actual sound* (audio stems, not MIDI)**
> *"…and use S&S's sounds, not my instruments."*
- **Path:** after generation, `sceneRenderOnly({trackIds})` → per‑track WAV → the bridge **imports the audio files into Live tracks** (this is exactly the proven "Freesound Sampler" Extension pattern — download a file, drop it on a track). **Transports:** Extension ✅ (file import is a known capability), M4L ✅. **S&S has:** per‑track stem render + cache.

**F6 — Transition between two Live sections** *(S&S‑unique)*
> *"Make a transition from this section to that one."*
- **Path:** `create_transition` (async, S&S's unique 6‑stage engine) → rendered WAV (+ plan) → import as a clip/region on the Live timeline between the two sections. **Transports:** Extension/M4L (file import). **S&S has:** the whole transition generator.

### Group II — Read‑Live‑as‑context (informs all of Group I) · brain A · the secret sauce

**F7 — Live Set → S&S contract** ⭐ *(see §2 for the full mapping)*
- The capability that makes F1–F6 "fit." Read tempo + scale + harmonic content from the LOM, construct the S&S contract object. **Transports:** AbletonOSC (read + observe), Extension (snapshot at invocation), M4L (read + observe). **S&S has:** the contract type + `generateContractFromPrompt` (can synthesize the full contract from `{prompt, bpm, key, barLength}`).

**F8 — Ambient Set‑awareness for the S&S chat agent**
> The S&S agent *knows what's already in your Live project* and reasons about it: *"your high end is busy — I'll write a sub bass."*
- **Path:** wire the Live snapshot from F7 into the chat‑plugin's **`getAmbientContext()`** (which is already fetched once per turn and injected into the system prompt). Now the agent's suggestions are Set‑aware without an explicit read step. **Transports:** AbletonOSC/M4L (needs a live read each turn). **S&S has:** the `getAmbientContext` hook in `agent-loop.ts`.

### Group III — Push S&S → Live (materialize / mirror) · brain A or C

**F9 — "Send active scene to Live"** *(programmatic P1)*
> One click in S&S materializes the current scene as tracks/clips in the open Set — no export‑and‑drag.
- **Path:** `getTrackMidiData(trackId)` per track → translate → Live tracks + clips at Set tempo. **Transports:** all three. **S&S has:** `getTrackMidiData`, scene model.

**F10 — "Send whole project as an arrangement"**
> Each S&S scene → a Session **row/scene** (or an Arrangement **region**), in order, with S&S transitions between.
- **Path:** iterate scenes (+ transitions from F6) → lay out across Session scenes or the Arrangement timeline. **Transports:** Extension (arrangement building is demonstrated) / M4L / OSC. **S&S has:** the `.sasproj` scene+transition model.

**F11 — Live mirrors S&S in real time** (event‑driven)
> Activate a scene / change BPM / hit play in S&S → Live follows.
- **Path:** subscribe to S&S **SSE `/events/stream`** (`scene:activated`, `bpm:changed`, `transport:play/stop`, `preset:loaded`, `transition:created`, `workflow:completed`) → translate each to a LOM call (`song.tempo=`, fire scene, `song.start_playing`). **Transports:** AbletonOSC / M4L only (continuous). **Extension ❌.** **S&S has:** the full domain‑event bus + SSE fan‑out.

### Group IV — Perform across both (live, bidirectional) · brain A or C

**F12 — Transport + clip‑launch sync**
> S&S deck activation ↔ Live Session scene fire; tempo follows.
- **Best via Ableton Link (P2)** for tempo/phase; **OSC/M4L** for the clip‑launch mapping on top. **Transports:** OSC/M4L (+ Link for tight tempo). **S&S has:** deck system, `transportGetPosition`, instant‑tier controls.

**F13 — "Prepare the next moment"** *(the render‑tier performance gesture)*
> As Live's playhead nears a section boundary, S&S **pre‑renders the next transition** so it's ready to drop on the bar.
- **Path:** observe Live playhead (LOM `song.current_song_time` via OSC observer) → when near boundary, fire `create_transition` (async) → arm it. **Transports:** AbletonOSC/M4L (needs the playhead observer). **S&S has:** transition engine + the instant/render tier split already designed for exactly this in the Push work.

**F14 — Live as master clock, S&S as generative fill**
> Live drives tempo/phase; S&S generates/varies parts that land on the bar.
- Link (P2) for the clock + F1/F3 for the fills, quantized to phase. **Transports:** Link + OSC/M4L.

### Group V — Agent‑as‑tool (architecture B, the Producer‑Pal mirror) · brain B

**F15 — A Live‑side agent calls S&S's MCP plan API**
> An M4L‑Node bridge (or Claude Desktop/Cursor pointed at S&S) drives generation via S&S's **typed, reversible plan model**.
- **Path:** Live‑side agent → `sas_create_plan` (free‑text intent → typed Plan) → `sas_validate_plan` (errors carry `suggestedFix`) → `sas_apply_plan` (**auto‑checkpointed, reversible**) → mirror result into Live (F9). Undo via `sas_undo_checkpoint`. **Transports:** M4L‑Node (resident server/client) or any MCP client. **S&S has:** the entire MCP plan surface on `:19100` — **nothing new server‑side.**

**F16 — Expose Live's LOM as S&S tools** (architecture A, taken all the way)
> Register `live_read_set` / `live_create_track` / `live_create_clip` / `live_fire_scene` / `live_set_tempo` into S&S's ToolRegistry.
- The S&S agent treats Live as just another domain surface; everything stays on the single discovery surface (and so is automatically reachable from chat, CLI, and MCP). **Transports:** the registered tools talk to Live via OSC/M4L under the hood. **S&S has:** the ToolRegistry + EntityResolver patterns to model it on.

---

## 2. The differentiator in detail — Live Set → S&S contract (F7)

This is the flow that makes S&S *more* than "a loop folder you drag in." S&S's generation is governed by a **contract**; build that contract from the user's open Set and every generated part is harmonically/rhythmically coherent with their project.

**S&S contract shape** (`contract-prompt.types.ts`): `{ bpm: number; key: { tonic; mode }; chords: string[] /* "Root:type" */; genre: string|null }`.

**Reading it from the LOM:**

| Contract field | LOM source | Notes |
|---|---|---|
| `bpm` | `song.tempo` | direct, exact |
| `key.tonic` / `key.mode` | **Live 12** `song.root_note` + `song.scale_name` (global scale) | pre‑12 or scale‑off: **infer** from the pitch‑class histogram of existing clip notes |
| `chords[]` | infer from existing clip notes (vertical slices) **or** let S&S generate them | full chord inference is hard; **easier path below** |
| `genre` | user‑supplied (the prompt), or a default | not in the LOM |

**The pragmatic shortcut:** you don't have to infer a full chord progression. S&S's `generateContractFromPrompt(prompt, barLength, siblings)` can **synthesize the whole contract** from a short text intent plus `{bpm, key}`. So F7 can be as light as: *read tempo + scale → pass `{prompt:"warm sub bass", bpm, key}` → S&S fills in chords/genre → generate.* Richer harmonic fit (reading the actual chords) is an upgrade, not a prerequisite.

---

## 3. Transport × flow capability matrix

| Flow | Extensions SDK (one‑shot, Suite‑beta) | AbletonOSC (continuous, MIT, no gate) | M4L + Node (continuous, Suite/$199) |
|---|:---:|:---:|:---:|
| F1–F4 generate‑into‑Live (one‑shot) | ✅ (nice in‑Live UI) | ✅ | ✅ |
| F5/F6 import S&S **audio** stems/transition | ✅ (file‑import proven) | ⚠️ (OSC places notes well; file import is awkward) | ✅ |
| F7 read Set → contract (snapshot) | ✅ | ✅ | ✅ |
| F8 ambient Set‑awareness (per‑turn read) | ⚠️ (only when invoked) | ✅ | ✅ |
| F9/F10 push S&S → Live | ✅ | ✅ | ✅ |
| **F11 mirror S&S→Live (events)** | ❌ no daemon/events | ✅ | ✅ |
| **F12–F14 live performance / observe playhead** | ❌ | ✅ | ✅ |
| F15 Live‑agent → S&S MCP plan | ➖ (could `fetch` MCP, but one‑shot) | ➖ | ✅ (resident) |
| F16 Live‑as‑S&S‑tools | ✅ (calls back to S&S) | ✅ (the under‑the‑hood transport) | ✅ |
| **Edition gate** | Live 12 **Suite beta** | **any** edition | **Suite or $199** |
| **Latency** | n/a (one‑shot) | ~100 ms tick | device‑rate |

**Reading the matrix:** the **Extensions SDK shines for one‑shot, UI‑rich, content‑into‑Live** (F1–F6, F9/F10) but **cannot do anything continuous** (F8 partial, F11–F14 ❌). **AbletonOSC is the only no‑gate option and covers the continuous flows** — best for prototyping and for the performance/mirror group. **M4L covers everything** but carries the Suite/$199 gate.

---

## 4. Recommended shape

1. **Keep the brain in S&S; expose Live as a surface (F16).** Register `live_*` tools into the existing ToolRegistry so chat/CLI/MCP all reach Live for free, and the bridge stays one chokepoint. Don't build a second agent.
2. **Prototype on AbletonOSC** (MIT, no gate, covers continuous + one‑shot) to prove **F1 (contract‑aware generate) + F7 (read context)** end‑to‑end. Fastest path to a "holy shit it fits my track" demo.
3. **Then ship the consumer path as an Extension** for the polished one‑shot UX (F1–F6, F9) once a Suite‑beta audience is acceptable — reusing the *same* `:7655` calls.
4. **Layer in the performance flows** (F11–F14) on the OSC/M4L transport, paired with **Ableton Link (P2)** for tempo.
5. **Offer the MCP plan path (F15)** almost for free — S&S's MCP server already exists; it just needs a Live‑side client and the F9 mirror.

**The single first flow to build (tangible, end‑to‑end):** *contract‑aware bass into Live.*
```
Live (selected scene) ──read──▶ tempo + scale + clip notes
                                        │  build {bpm,key,prompt:"warm sub bass"}
                                        ▼
POST :7655 /execute dsl_generate_midi ──▶ { jobId }
GET  :7655 /jobs/{jobId}/wait ──────────▶ notes[{pitch,startBeat,durationBeats,velocity}]
                                        │  beats → Live beat‑time
                                        ▼
LOM: create MIDI track ▶ create clip ▶ clip.add_new_notes  (tempo already matches)
```
Everything on that path already exists on the S&S side. The only new code is the Live‑side adapter and the contract‑builder.

---

## 5. Constraints & non‑flows (be honest about the walls)

- **❌ "Shuffle the *sound* of a Live track."** S&S's sounds are Surge XT presets inside *S&S's* engine. The bridge cannot repaint a device inside Live. The closest real flow is **F5** (render S&S's sound to audio, import it) — a *new audio clip*, not a preset swap on a Live device.
- **❌ Synchronous generation.** Render‑tier tools are async + hold a **global render lock**. The Live UX must fire‑and‑poll; only one render‑tier op runs at a time. Don't design a flow that blocks Live waiting on a synchronous `compose_scene`.
- **❌ Continuous flows on the Extensions SDK.** It's one‑shot, no daemon, no event subscription. F11–F14 (and live F8) **must** use AbletonOSC or M4L.
- **❌ Running code on Push 3 / driving real‑time audio from an Extension.** Out of scope for P4 (see proposals doc anti‑patterns).
- **⚠️ Live has no first‑class "key" pre‑12.** Plan for the infer‑from‑notes fallback (or require Live 12 scale awareness).
- **⚠️ OSC ~100 ms tick.** Fine for generate/mirror/observe; keep anything that must feel instant (a performance trigger) on Link or direct MIDI, not OSC round‑trips.

---

## 6. Open questions to resolve before building

1. **Brain decision:** confirm the F16 "Live‑as‑ToolRegistry‑surface" approach vs a standalone bridge service. (Recommend F16.)
2. **Transport for v1:** AbletonOSC (no gate, recommended) vs Extension (nicer UX, Suite‑beta). Driven by the target audience's edition.
3. **Contract richness:** ship F7 with the light `{bpm,key,prompt}` path first, or invest in chord inference from clip notes? (Recommend light first.)
4. **Note‑time units:** confirm S&S `startBeat`/`durationBeats` ↔ Live beat‑time conversion (both beat‑based; should be 1:1 at matching tempo — verify clip‑relative vs song‑relative origin).
5. **Live‑side write scope:** which `live_*` tools to expose first (read_set, create_track, create_clip, add_notes, fire_scene, set_tempo) — keep the v1 set small.
