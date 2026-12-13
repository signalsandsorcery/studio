# How I Added Text Search to 3,500 Synth Presets

*Natural-language patch browsing with CLAP embeddings. No GPU, no hand-labeling, no ML PhD required.*

---

Every synth player knows this moment: you can hear the sound you want ("a warm, slightly detuned analog pad with a slow attack") and what the preset browser offers you is `Preset_047`, `BS Wobble 3`, and a folder taxonomy that files an 808 under *Leads*.

Preset names lie. Folders lie harder. Meanwhile the sound you're imagining is described perfectly well by the sentence in your head, which until recently was useless as a search query.

This post is about fixing that. I added text search over roughly 3,500 Surge XT synth presets, so typing "aggressive growling bass" or "airy pan flute" returns patches that actually sound like that. It runs on a laptop, needed zero manual labeling, and the core of it is one idea you can reuse for sample libraries, other synths, effects, basically any pile of audio-adjacent stuff you own.

The code is open source (MIT): [github.com/shiehn/sas-patch-service](https://github.com/shiehn/sas-patch-service)

## Quick context, then we go standalone

I build [Signals & Sorcery](https://signalsandsorcery.com), a music app where you describe layers in plain language ("dusty lo-fi keys", "rolling acid bass") and the app generates MIDI and picks sounds. The MIDI side had gotten good. The sound side was embarrassing: when you asked for "dusty lo-fi keys," the app picked a random preset from a category folder. All that language you typed, describing exactly the timbre you wanted, was thrown away at the moment it mattered most.

That's my use case. But nothing below is specific to my app. It's a general recipe.

## The one idea you need: a shared map of text and sound

The whole system rests on a single model family: CLAP (Contrastive Language-Audio Pretraining; I used [LAION-CLAP](https://github.com/LAION-AI/CLAP), which is open source). CLAP is two encoders trained together:

- an **audio encoder**: audio clip in, a point in a 512-dimensional space out
- a **text encoder**: sentence in, a point in *the same space* out

Trained on huge piles of (audio, caption) pairs, the two towers learn to place matching text and audio near each other. That's it. That's the whole trick:

```
                    THE SHARED EMBEDDING SPACE (512-d)

   "warm analog pad" ──text──▶  •
                                 ↖ close = similar
                              •──── audio of an actual warm pad

   "aggressive bass"  ──text──▶      •
                                      ↖
                                   •──── audio of a growly bass

   distance in this space ≈ "does this sound like that description?"
```

Once everything lives in one space, search is embarrassingly simple: embed all your audio once, embed the user's query at search time, rank by cosine similarity. No classifier to train, no tags to write, no taxonomy to argue about.

If you remember one thing from this post, make it this: **you don't need to train anything.** You need to render, embed, and compare.

## Problem: a synth preset isn't audio

Here's the wrinkle that makes presets more interesting than a sample library. A preset is a bag of parameters, not a sound. It doesn't have audio until you play something through it, and what you play changes what it is. The same patch can be a smooth sub when you hold C1 and a plucky lead when you play staccato at C5.

So the question "what does this patch sound like?" is malformed. The answerable question is: what does this patch sound like *when played in the ways people actually play?*

My answer: render every patch through a small suite of deterministic MIDI probes. Tiny, fixed musical performances chosen to span register, articulation, and polyphony:

```
             THE PROBE SUITE (same 5 performances for every patch)

  bass-riff     ♪♪·♪♪·♪♪   syncopated 8th-note riff around C1
  low-sustain   ▬▬▬▬▬▬▬▬   one held C2, 4 seconds
  mid-phrase    ♪ ♪ ♪ ♪     melodic phrase C4 to G4, medium gates
  pad-chord     ▓▓▓▓▓▓▓▓   Cmaj7 held 5 seconds (the polyphony probe)
  staccato      ▮ ▮ ▮ ▮     90 ms stabs across octaves (the transient probe)

        patch × 5 probes = 5 renders = 5 audio embeddings
        + one mean-pooled "overall character" vector per patch
```

This gives every patch a behavioral fingerprint rather than a single snapshot. Keep the per-probe vectors around. They pay off twice later.

## The pipeline

```
  OFFLINE (once per library)                          ~8 minutes on a laptop
  ┌──────────┐   headless   ┌───────────┐   CLAP    ┌──────────────────┐
  │ 3,533    │─────────────▶│ ~14,000   │──────────▶│ vectors:          │
  │ patches  │  render      │ probe     │  audio    │  per-probe (obs)  │
  │ (.fxp)   │  (surgepy)   │ WAVs      │  encoder  │  + pooled/patch   │
  └──────────┘              └───────────┘           └────────┬─────────┘
                                                             │ saved as a
                                                             ▼ flat index
  ONLINE (every search)                              ┌──────────────────┐
  "warm analog pad" ──▶ CLAP text encoder ──▶ 512-d ─▶│ cosine rank      │──▶ top-k
                        (the ONLY inference           │ (numpy dot       │
                         at query time)               │  products)       │
                                                      └──────────────────┘
```

Some numbers, because the accessibility story lives in the numbers:

- **Rendering.** Surge XT has an official headless Python binding (`surgepy`). Median render was 0.21 seconds, and all ~14,000 probe renders took about 8 minutes on a MacBook. No DAW, no audio interface, no GPU.
- **Embedding.** CLAP inference is comfortable on CPU. The whole index, every vector for 3,533 patches, is a few dozen megabytes of float32.
- **Search.** Ranking is literally normalized dot products over a couple of matrices. Microseconds. My "vector database" is a `.f32` file and numpy. You do not need a vector DB for 3,500 of anything.

The end-user version of this ships as a ~44 MB index pack: vectors plus content hashes. The app intersects the hashes with whatever presets the user actually has installed, so I never redistribute anyone's patches, just the math about them. The only network call at query time is one tiny text-embed request.

## Ranking: two stages, and a smarter shuffle

Search runs in two stages:

```
  query vector q
      │
      ▼
  STAGE 1  cosine(q, pooled)  over all patches        → sort, keep top ~40
      │        "overall character" pass
      ▼
  STAGE 2  for each survivor:  best probe score
           score = 0.5·pooled + 0.5·max_probe( cos(q, probe_vec) × weight )
      │
      ▼
  top-k, then:  🎲 = softmax-weighted SAMPLE from top-N (temperature 0.3),
                without replacement
```

Two details here that I'd defend in a fight.

**The probe rerank** lets a patch win on its best behavior. A patch that's mediocre "on average" but gorgeous on the held-chord probe is exactly what you want for "lush pad". The pooled vector alone smears that away.

**Shuffle as sampling.** The UI has a dice button, "give me another one." Uniform random is how you get a kazoo when you asked for a pad. Instead, shuffle samples from the softmax over the top-N scores and never repeats until the pool is exhausted. It feels like browsing a neighborhood instead of spinning a roulette wheel. This one change did more for perceived quality than any model improvement.

## Four things that bit me (so they don't bite you)

**1. A broken model checkpoint that looked fine.** The first CLAP checkpoint I grabbed embedded a sine wave and white noise at cosine similarity 0.98. Every audio clip mapped to nearly the same point, which made retrieval silently meaningless. The sibling checkpoint of the same model was fine. Lesson: before trusting any embedding model, run a synthetic sanity battery. Sine vs. noise vs. clicks should land far apart. Thirty lines of code, saves a week of confusion.

**2. Prompt templates matter, even here.** Embedding the raw query `"warm analog pad"` underperformed embedding `"this is the sound of warm analog pad"`. Precision@5 went from 0.376 to 0.447, a 19% relative improvement, for free. CLAP saw captions during training, so talk to it in caption-shaped sentences.

**3. Don't filter by category. Really.** My instinct was to constrain search to the "right" folder (query says bass, so only search Basses). Then I watched open retrieval answer "deep sub bass" with exactly the right sounds, which happened to be filed under *Leads* and *FX*. The folder taxonomy encoded the sound designer's intent, not the audio. The embeddings listen; folders remember. I deleted the category mask and never looked back.

**4. Your ears are the only benchmark that matters.** I gated the launch on a blind A/B: same prompt, semantic pick vs. the old random pick, no labels, me voting. Semantic won 97.4% of decided rounds. But the inverse finding matters more. I later tried every automated judge I could bolt on (CLAP self-similarity, audio-aesthetics models, even an LLM listening panel) and none of them could predict which sounds I'd actually keep. The LLM judge managed 79% against a 76% just-say-yes baseline. Metrics get you into the neighborhood. Taste lives somewhere else. Ship gates should be blind listening, not dashboards.

## Level 2: let the notes pick the sound

Remember those per-probe vectors? Here's the second payoff.

In my app, by the time a sound is being chosen, the MIDI part already exists. Which means I know how the patch will actually be played, and I can weight each patch's probe scores to match:

```
   the MIDI part                          probe weights
  ┌────────────────────┐
  │ ♪ chords, long     │──▶ polyphonic + sustained ──▶ trust pad-chord render
  │ ♪ 16ths, short     │──▶ staccato/dense         ──▶ trust staccato render
  │ ♪ low mono riff    │──▶ low + busy             ──▶ trust bass-riff render
  │ ♪ held bass note   │──▶ low + sustained        ──▶ trust low-sustain render
  └────────────────────┘        (ambiguous part? → no bias, plain search)
```

The same query, say "dark and cinematic", should return different patches for a sustained chord bed than for a rapid staccato line, because a slow-attack patch is objectively wrong for 90 ms notes no matter how dark and cinematic it is. The register, gate lengths, and polyphony of the part are computed in a few lines from the MIDI itself. No extra model, no extra rendering, just choosing which probe's opinion to trust.

I think this is an underexplored pattern in general: context you already have (the notes) is free ranking signal. Text describes the vibe; the MIDI describes the job.

## Level 3: closing the loop and breeding new patches

Once you can score any patch against any sentence, you can do something stranger: generate patches. Not with a neural network hallucinating audio, but by evolving synth parameters with CLAP as the fitness function:

```
        ┌────────────── the evolution loop ───────────────┐
        │                                                 │
   seed patches ──▶ mutate/crossover ──▶ render probes ──▶ CLAP score vs
   (nearest             params               (fast!)      target sentence
    neighbors of                                          e.g. "airy pan flute"
    the target)                                                │
        ▲                                                      │
        └──────────── keep the fittest, repeat ────────────────┘
```

Because headless rendering is fast, a full campaign (population 24, 8 generations) takes seconds. A sweep across 91 target descriptions took about an hour and beat the existing library's best match on 85 of them, at least by the numbers.

And then the honest part. In blind listening, the bred patches won in some families and lost in others. They genuinely beat human presets on pads, drones, and evolving textures, sounds where interesting motion matters more than precision. They lost on electric pianos, percussion one-shots, and iconic references, where transient detail and decades of craft win. So the shipped library got a curated handful of evolved patches in the families where they earned it, and the losers stayed in the lab. Optimizing a similarity score is easy. Earning a spot next to a human sound designer's work is not. Honestly I find that result more encouraging than a clean sweep would have been, because it tells you where the frontier actually is.

## Do this yourself: the recipe

The minimal weekend version, for whatever pile of sound you own:

1. **Get audio for every item.** Samples: you already have it. Synth presets: headless render (Surge via `surgepy`; many other synths host fine in Python via Spotify's [pedalboard](https://github.com/spotify/pedalboard)). Use 2 to 5 fixed MIDI probes, not one.
2. **Embed with LAION-CLAP** (CPU is fine). Sanity-check the checkpoint with synthetic signals first.
3. **Store vectors in a flat file.** Below ~100k items, numpy cosine beats setting up any vector database.
4. **At query time:** embed `"this is the sound of {query}"`, dot product, top-k, softmax-sample for your shuffle button.
5. **Evaluate with a blind A/B against random.** Ears, not metrics.

And some directions I'd love to see other people run with:

- **Sample library search.** The easy mode, since there's no rendering step: "crunchy breakbeat", "wet clap", "tape-saturated rhodes chord" over your 40 GB sample folder.
- **Search-by-audio.** CLAP's space is joint, so audio works as a query too. Hum into a mic, or point at a reference track's stem, and retrieve the closest patch/sample. Same index, zero new code.
- **Other synths.** Vital, Dexed, and friends have huge free preset ecosystems and headless/pluggable hosts. The recipe transfers directly.
- **Library dedup and auto-tagging.** Cosine-cluster your own patches to find the 40 near-identical saw basses you've saved over the years.
- **Text-guided effects.** The same CLAP-as-critic trick works on FX parameters (see the *Text2FX* paper): "make it sound farther away."
- **Performance context as signal.** The MIDI-aware trick above, but for your context: BPM, key, what the other layers are doing.
- **Evolution for your own sound.** Seed with your favorite patches, aim at a sentence, and treat the survivors as sketches to finish by hand.

## The takeaway

None of this required training a model, renting a GPU, or labeling a single preset. The heavy lifting, a joint text-audio space, was done by people who trained CLAP and gave it away. What was left was plumbing with taste: deciding what a patch's "sound" even means (probes), being paranoid about silent failures (sanity batteries), and refusing to ship anything my own ears didn't prefer blind.

That's the part I want techy music people to hear. The interesting layer of ML-for-music right now isn't model training. It's applying embeddings to the specific, weird, lovingly-hoarded piles of sound you already have. The models are commodities. Your library, your probes, your taste: that's the product.

*The full pipeline (rendering, indexing, evaluation harness, evolution loop) is MIT-licensed at [github.com/shiehn/sas-patch-service](https://github.com/shiehn/sas-patch-service), and the feature is live in [Signals & Sorcery](https://signalsandsorcery.com).*
