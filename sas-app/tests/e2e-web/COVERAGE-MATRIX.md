# What the page tests cover: Studio Web in a desktop window and on a phone

Domains: `docs/programs/five-platform-full-ui-e2e-matrix-2026-12-31.md` in the management repository (S-1393). `coverageMatrix.test.ts` fails when a test named here is gone. It can't tell whether a test is good.

`desktop-window.spec.ts` runs at 1280x800 and 1440x900 where the size matters. The services are stand-ins that refuse what the real ones refuse (`helpers/gateway-rules.ts`, `helpers/pretended-services.ts`).

## 1. Shell, account and projects

| What | Test file | Test |
| --- | --- | --- |
| First visit, and sign-in from it | `first-visit.spec.ts` | whoever signs in from that page |
| New project | `new-project-clears-tracks.spec.ts` | creating a new project clears previous |
| Open and switch | `page-actions.spec.ts` | another song is opened from the list |
| Save | `project-files.spec.ts` | ordinary Save keeps a named clip |
| Save As, in the browser | `project-files.spec.ts` | Save As changes the displayed name |
| Save As, into the account (the service's own rules) | `desktop-window.spec.ts` | in a song that was saved under another name |
| Rename | `web-actions.spec.ts` | a song renamed in the menu keeps its tracks |
| Cancel and Escape while a name is being saved, and a service that never answers | `desktop-window.spec.ts` | a name that the service never answers for |
| Delete | `edit-history-flow.spec.ts` | deleting the open project shows the other one |
| `.sasplay` out and in | `project-files.spec.ts` | Save As exports exact MIDI timing |
| A Desktop project is refused in words | `desktop-project.spec.ts` | no form of it is opened |
| No Ableton export on Web | `no-dead-buttons.spec.ts` | the page offers no Ableton export |
| Undo and Redo | `steve-regressions.spec.ts` | Scene CRUD (Add |
| Settings by keyboard | `keyboard-shortcuts.spec.ts` | undo, save, settings and help work; help opens where / needs Shift, keeps Tab inside and lists no Desktop-only keys |
| About: the 10 open source parts | `desktop-window.spec.ts` | About names every open source part |
| Every word has 4.5:1 (3:1 when large): 21 places, in a window and on a phone | `readable-words.spec.ts` | the page, its menus, its windows |
| Sign-in window | `web-login.spec.ts` | Web Clerk can be dismissed and retried |
| A sign-in that ran out | `account-create.spec.ts` | a sign-in that ran out is renewed unseen |

## 2. Scenes, transport and Glyphs

| What | Test file | Test |
| --- | --- | --- |
| Add, duplicate, rename, delete a scene | `steve-regressions.spec.ts` | Scene CRUD (Add |
| 2, 4, 8 and 16 bars by their buttons | `desktop-window.spec.ts` | a description in flats |
| 4/4, 3/4 and 6/8 by the list | `desktop-window.spec.ts` | a description in flats |
| The eight other meters by the list: beats and bars of the chords | `desktop-window.spec.ts` | every other meter is chosen |
| Play in the middle, nothing wider than the window (1280, 1440) | `desktop-window.spec.ts` | a description in flats |
| Play and Stop are heard | `transport-tools.spec.ts` | tempo through the page API |
| A waiting scene says so; each bar is lit in its turn | `desktop-window.spec.ts` | the master meter is lit |
| The next scene begins on time | `second-scene.spec.ts` | parts made while the first scene still plays |
| Freeze a scene, then play | `stem-freeze.spec.ts` | While a scene freezes, Play is off |
| Freeze and unfreeze a track | `stem-freeze.spec.ts` | The badge on a row freezes the track |
| Scene level | `scene-match.spec.ts` | the level of one scene is heard |
| Anchor Mix | `track-mixer.spec.ts` | Anchor Mix moves every fader |
| Glyphs, their inspector, no WebGL left behind | `scene-glyphs.spec.ts` | every card, the dock and the inspector |

## 3. Chords and tempo

| What | Test file | Test |
| --- | --- | --- |
| A description gives key, chords and tempo, in flats | `desktop-window.spec.ts` | a description in flats |
| The first scene sets the tempo, the second keeps it, deleting frees it | `orchestration.spec.ts` | the second scene holds the tempo |
| Key, chords and genre | `musical-context.spec.ts` | a tempo, key, chords and genre |
| Other chords in the same key | `desktop-window.spec.ts` | with the mouse a musician |
| Another chord for one beat | `desktop-window.spec.ts` | with the mouse a musician |
| Chord preview is heard | `chord-preview.spec.ts` | the chord grid follows the bar |

## 4. Panels and sounds

| What | Test file | Test |
| --- | --- | --- |
| Only the Web panels | `web-profile.spec.ts` | the page has Scenes, Chords, Drums and Synths |
| 3,369 sounds in 24 categories | `web-synth-presets.spec.ts` | Simulacrum has 3,369 presets |
| Multi-Synth Switcher, User Preset CRUD and Undo | `web-synth-presets.spec.ts` | Multi-Synth Switcher & Universal Category/Preset CRUD Browser |
| Favorites, Hide and Reset | `desktop-window.spec.ts` | with the mouse a musician |
| Shuffle | `shuffle.spec.ts` | every press changes the sound |
| Create waits in both panels | `account-create.spec.ts` | while Drums or Synths makes a part |
| Volume, pan, Mute, Solo | `track-mixer.spec.ts` | the faders, buttons and meters on the page |
| An octave up and down (piano roll) | `desktop-window.spec.ts` | with the mouse a musician |
| Delete a track and make another | `desktop-window.spec.ts` | in a song that was saved under another name |

## 5. Effects and master

| What | Test file | Test |
| --- | --- | --- |
| The master meter's lit width, dark after Stop | `desktop-window.spec.ts` | the master meter is lit |
| Master effects: add, bypass, reorder, remove | `rack-tools.spec.ts` | open drawer |
| Track and panel effects are heard | `panel-effects.spec.ts` | a track's own effects are heard |
| The delay keeps to the tempo, in the sound | `rack-effects.spec.ts` | a delay keeps to a note length |
| All 14 lengths of the delay, by the list | `desktop-window.spec.ts` | with the mouse a musician |
| The last value set in an effect's window, before a reload at once | `leave-at-once.spec.ts` | the last value chosen in an effect's window |
| Equalizer, compressor, limiter, reverb | `rack-effects.spec.ts` | the equalizer, compressor, limiter and reverb |
| Chorus, filter, drive, tremolo, delay | `rack-effects.spec.ts` | each of the five |

## 6. Transitions, export and publishing

| What | Test file | Test |
| --- | --- | --- |
| All four kinds, after Save As, a new part and a freeze | `desktop-window.spec.ts` | in a song that was saved under another name |
| Listen has sound | `desktop-window.spec.ts` | in a song that was saved under another name |
| Inpaint of four bars without a wish, its dark preview bar, two transitions for one way, fades at the ends and an intro | `song-with-choices.spec.ts` | what is set without a wish; the same on a phone of 360 by 800 |
| The scenes are whole in the song, whatever the arrangement does with them | `song-with-choices.spec.ts` | an arrangement with fades, resting tracks and repeats |
| Scenes without levels are equally loud in the song; a level that was set stays | `song-with-choices.spec.ts` | a loud and a quiet scene |
| The Arranger's sections | `arranger-flow.spec.ts` | seed scenes, edit, undo |
| Export: mix, master and stems | `song-export-stems.spec.ts` | the stems add up to the Mix |
| Publish, with the Glyphs | `song-publish.spec.ts` | the song goes to the music site |
| Update the Glyphs of a published song | `song-publish.spec.ts` | the song goes to the music site |
| Take down | `song-publish.spec.ts` | the song goes to the music site |

## On a phone

Real touches at 412x915 and 360x800. After each step nothing is wider than the screen. The last two rows use a mouse in a narrow window.

| What | Test file | Test |
| --- | --- | --- |
| A description, 2, 4 and 16 bars, the meter, a chord for one beat | `phone-journey.spec.ts` | on 412 by 915 a scene |
| Parts made in Drums and Synths | `phone-journey.spec.ts` | on 412 by 915 a scene |
| Octave up and down, pan to one side and back, Mute: in the notes and in the sound | `phone-journey.spec.ts` | on 412 by 915 a scene |
| Another sound, and a favourite | `phone-journey.spec.ts` | on 412 by 915 a scene |
| An effect on the master, there after a reload | `phone-journey.spec.ts` | on 412 by 915 a scene |
| A panel's delay, its length | `phone-journey.spec.ts` | on 360 by 800 an effect, a deleted part |
| Delete a part, Undo and Redo | `phone-journey.spec.ts` | on 360 by 800 an effect, a deleted part |
| The Glyph's large view | `phone-journey.spec.ts` | on 360 by 800 an effect, a deleted part |
| About | `phone-journey.spec.ts` | on 360 by 800 an effect, a deleted part |
| New song, and back to the one before | `phone-journey.spec.ts` | on 360 by 800 an effect, a deleted part |
| Duplicate, add, delete and rename a scene | `phone-journey.spec.ts` | on 360 by 800 the song gets a name |
| Rename the song | `phone-journey.spec.ts` | on 360 by 800 the song gets a name |
| All four kinds of transition, and Listen | `phone-journey.spec.ts` | on 360 by 800 the song gets a name |
| Publish, update the Glyphs, take down | `phone-journey.spec.ts` | on 360 by 800 the song gets a name |
| A sound hidden from shuffle, and Reset | `phone-journey.spec.ts` | on 360 by 800 a hidden sound |
| The eight other effects of a panel: each is added and opened | `phone-journey.spec.ts` | on 360 by 800 a hidden sound |
| The level of a scene, pulled from beside its thin fader | `phone-journey.spec.ts` | on 360 by 800 a hidden sound |
| Anchor Mix, measured again afterwards | `phone-journey.spec.ts` | on 360 by 800 a hidden sound |
| `.sasplay` out and in | `phone-journey.spec.ts` | on 360 by 800 a hidden sound |
| Play in the middle; the master meter moves | `android-mobile-lab-regressions.spec.ts` | dead-centered Play button |
| A waiting scene, bar by bar; freeze, then play | `android-mobile-lab-regressions.spec.ts` | dead-centered Play button |
| A transition after Save As | `android-mobile-lab-regressions.spec.ts` | dead-centered Play button |
| The second scene keeps the tempo | `mobile-synth-and-bpm-lock.spec.ts` | locked BPM on 2nd contract |
| What a finger has to hit is big enough | `phone-panels.spec.ts` | what a finger has to hit |

## Not covered

- The eight other time signatures are chosen and seen in the chords, but not listened to.
- On the Web a Save As has no Cancel of its own. Desktop's is in `save-as-progress.spec.ts`.
- Real sign-in, the live gateway and the real music site are not reached from here.
- Firefox and WebKit were not run for `desktop-window.spec.ts`.
- These specs test partly or only values they make themselves, so nothing above relies on them: `fx-chain-tools`, `fx-rack-edit`, `fx-error-recovery`, `error-recovery`, `sample-track-params`, `composite-producer-loop`.
- On a phone: Freeze all has no button. The effects other than the delay are opened, but their knobs are not turned by touch. No test here runs on a real phone.
