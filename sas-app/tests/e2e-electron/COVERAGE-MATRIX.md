# What the Desktop tests cover: Studio on macOS, Windows and Linux

Each row names one test that does it. `desktopCoverageMatrix.test.ts` fails when a test named here is gone. It can't tell whether a test is good.

"Runs on" says where the test can run: `all` is macOS, Windows and Linux. It doesn't say that the last run there passed.

The tests press the real controls of the app, with its real engine on an output that nobody hears, in a profile that is thrown away. Sound is measured at the Master or in a rendered file. The account service is a stand-in on this computer (`account-service.ts`).

## 1. Shell, account and projects

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| New project, by its name | `song-by-hand.spec.ts` | the song gives way to another one and comes back | all |
| Switch Project: the list, Cancel, open, take off the list | `song-by-hand.spec.ts` | the song gives way to another one and comes back | all |
| A second song in one session | `second-song.spec.ts` | everything a musician does each day | with a plug-in effect |
| Save As is the new name of a song | `authoring-flow.spec.ts` | rename a project via Save As | all |
| Save As says how far it is, and Cancel leaves nothing | `save-as-progress.spec.ts` | says how far it is | all |
| Save As over a taken name | `save-as-replace.spec.ts` | replaces only a name the user confirmed | macOS, Linux |
| Save As over a taken name is refused in words | `save-as-replace.spec.ts` | on Windows a project is not replaced | Windows |
| A full disk during Save As | `save-interrupted.spec.ts` | disk full during Save As | macOS, Linux |
| Quit keeps the last words, note and name | `quit-at-once.spec.ts` | however soon Quit comes | all |
| The open project taken off the list stays on disk | `edit-history.spec.ts` | removing the open project takes it off the list only | all |
| A project held by another program | `held-project.spec.ts` | another program holds it | all |
| A save that another program stops: the notice, until a save succeeds | `held-save.spec.ts` | the page says that the song is not saved yet | all |
| A project that does not open | `failed-open.spec.ts` | the project that was open comes back | all |
| Open Project with a pick inside a project, or the folder that holds only it | `open-from-inside.spec.ts` | a file or folder in it opens it | all |
| A project in a cloud folder: Cancel, while the open song plays on, a copy on this computer, the copy made before | `cloud-folder-project.spec.ts` | is copied here and opened with one press | all |
| Edits set aside for a missing sound: listed, brought back once it is there, taken out by one Undo | `set-aside-edits.spec.ts` | a sound that was missing is there again | all |
| A song of the Web (`.sasplay`) opens as a project | `web-song.spec.ts` | opens as a new project | all |
| Undo and Redo, thirty edits | `undo-everything.spec.ts` | thirty mixed edits | all |
| Undo and Redo of scenes | `edit-history.spec.ts` | scene edits undo and branch | all |
| Menu bar | `menus-and-keys.spec.ts` | the menu bar holds what is tried here | all |
| Keys | `menus-and-keys.spec.ts` | every key that Studio lists | all |
| Settings: the input and its level | `diagnostics.spec.ts` | the settings page closes the input | macOS, Linux |
| Settings: the bundle for a fault report | `diagnostics.spec.ts` | the bundle holds each call | macOS |
| Settings: a folder of sounds is imported by hand | `own-samples.spec.ts` | a folder is imported by hand | all |
| A folder of your own loops joins the loop library | `own-samples.spec.ts` | a folder of loops is imported by hand | all |
| Settings: folders of sounds get their places; the pack is backed up, removed and brought back | `library-by-hand.spec.ts` | are looked through, given their places and imported | all |
| Settings: the output is chosen, lost and there again | `sound-and-logs-by-hand.spec.ts` | the output is chosen by name | all |
| Settings: how much is logged, and the report with its tick | `sound-and-logs-by-hand.spec.ts` | how much is logged is chosen by hand | all |
| Settings: the log is switched off and on, shown and cleared | `account-and-settings.spec.ts` | the log is switched off and on by hand | all |
| Settings: every folder is shown | `account-and-settings.spec.ts` | every place where Studio keeps files | all |
| Settings: a sample pack is loaded, stopped, tried again | `last-buttons-by-hand.spec.ts` | a sample pack is loaded | all |
| Settings: Surge XT is asked for | `last-buttons-by-hand.spec.ts` | the button for Surge XT asks for it once | all |
| Settings: the `sas` command is installed and removed | `last-buttons-by-hand.spec.ts` | the command line is installed and removed | macOS, Windows |
| Settings: panels change places and go; one from a folder | `account-and-settings.spec.ts` | panels change places and go by hand | all |
| About, its notices and its links | `account-and-settings.spec.ts` | About names the version | all |
| Sign in, the account menu, sign out | `account-and-settings.spec.ts` | one signs in through the browser | all |
| Settings: the exports for Ableton are cleared, or not | `song-by-hand.spec.ts` | the exports for Ableton are cleared | all |
| The Cloud tab, and words to copy | `arranger-words.spec.ts` | a notice and a refusal are copied | all |
| Full screen, minimized, closed | `window-entries.spec.ts` | the song plays on in full screen | all |
| The window grows and is minimized by its own buttons | `account-and-settings.spec.ts` | the window grows | all |
| Every window and control has a name | `spoken-names.spec.ts` | every window and every control in it | all |

## 2. Scenes, transport and Glyphs

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| Name and delete a scene | `by-hand.spec.ts` | a scene named and deleted | all |
| Duplicate a scene | `scene-copy.spec.ts` | a double click on Duplicate | all |
| Bars, meter, chords and tempo | `scenes-by-hand.spec.ts` | length, meter, chords and tempo | all |
| Play and Stop of a scene | `new-scene-play.spec.ts` | it is heard, pressed once or twice | all |
| A scene that waits says so, each bar is lit in its turn, and it comes in on time | `scenes-by-hand.spec.ts` | a scene chosen while another plays waits | all |
| The line above the transport leads to the first thing to do | `song-by-hand.spec.ts` | A scene with nothing in it says what comes first | all |
| Freeze and unfreeze one scene and all scenes by their buttons, then Play | `song-by-hand.spec.ts` | Freeze of the scene and of all scenes | all |
| A frozen scene sounds the same | `freeze-scene.spec.ts` | a frozen scene sounds the same | all |
| A stale freeze | `freeze-stale.spec.ts` | a tempo change marks the stem stale | all |
| Scene level | `mixer.spec.ts` | a track slider, a panel strip and the scene fader | all |
| Anchor Mix | `sound-by-hand.spec.ts` | an anchored mix | all |
| Match scene levels, overall and by the kick | `match-levels.spec.ts` | the kicks are heard equally loud | all |
| Glyphs on the cards, the dock and the inspector; no WebGL left behind | `scene-glyphs.spec.ts` | are drawn in 3D on every card | all |
| The click | `metronome.spec.ts` | off by default, switched by the tools and by the button | all |

## 3. Chords and tempo

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| A description gives key, chords, genre, length, meter and tempo; one Undo | `cli-ui-parity/orchestration.spec.ts` | one description is one Undo | all |
| The first scene sets the tempo, the second keeps it, deleting frees it | `cli-ui-parity/orchestration.spec.ts` | the second scene holds the tempo | all |
| Another chord, by hand | `scenes-by-hand.spec.ts` | length, meter, chords and tempo | all |
| A track locks the key | `cli-ui-parity/musical-context.spec.ts` | a track locks the key | all |
| Chord preview | `cli-ui-parity/chord-preview.spec.ts` | Preview plays the chords | all |
| Words not sent yet are kept | `contract-words.spec.ts` | words typed and not sent are back | all |
| The chords show the bar that plays | `panel-meters.spec.ts` | the chords show the bar that plays | all |

## 4. Panels and sounds

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| All panels open, each with something in it | `all-panels.spec.ts` | the first ones are there at once | all |
| Synths, Bass, Arp, Ensemble, Pads, Drums, Instruments: add, describe, create, dice, volume, pan, mute, solo, copy, MIDI files, delete | `panels-by-hand.spec.ts` | from an empty panel to a part | all |
| Text2Voice: the same | `panels-by-hand.spec.ts` | from an empty panel to a part | macOS, Windows |
| Text2Voice: every choice of its form, other words, other music | `voice-form-by-hand.spec.ts` | a style sets the others | macOS, Windows |
| Cancel, Close and once more: a part, a scene, the drawer, alternatives, a frozen track | `second-thoughts-by-hand.spec.ts` | a track: a part kept | all |
| A key for Freesound, Import from a panel, a new project given up | `second-thoughts-by-hand.spec.ts` | a key for Freesound | all |
| The words of a song: part, note, a section opened in Compose | `second-thoughts-by-hand.spec.ts` | the words of a song | all |
| Drum fills: made, lit in their turn, made anew, added, deleted | `song-by-hand.spec.ts` | Drum fills: three are made | all |
| Import from another scene and from another panel; one Undo each | `song-by-hand.spec.ts` | parts are imported into it | all |
| Loops | `audio-panels-by-hand.spec.ts` | Loops: from the disk and from the library | all |
| Stems | `audio-panels-by-hand.spec.ts` | Stems: a description becomes sound | all |
| Prompt to audio | `audio-panels-by-hand.spec.ts` | Prompt to audio: a clip and a song | all |
| Mix Assets | `audio-panels-by-hand.spec.ts` | Mix Assets: each of the six | all |
| Recorder: takes, their preview and Stop | `recorder.spec.ts` | three passes and one Stop are three takes | macOS, Linux |
| Recorder: the input is chosen, a take is placed and deleted | `recording-tools.spec.ts` | the input is chosen and metered | macOS, Linux |
| Recorder: without an input | `recording-tools.spec.ts` | without an input the panel leads | macOS, Linux |
| Recorder: it says that Studio does not record here yet | `recording-elsewhere.spec.ts` | say so in plain words | Windows |
| Lyrics | `lyrics-tab.spec.ts` | written, changed, locked, undone | all |
| Chat: one request is one Undo step | `chat-undo.spec.ts` | a request is one step by its own words | all |
| The built-in synth is the sound of a new track | `simulacrum-default-local-lab.spec.ts` | new tracks across panels load Simulacrum | all |
| Dice, next of kin, ban, favourite | `sounds-by-dice.spec.ts` | the dice and the next of kin | all |
| Own presets: save, search, use, rename, delete | `user-presets.spec.ts` | in the panel: saved by name with Enter | all |
| Octave up and down | `mix-by-hand.spec.ts` | Oct + and Oct - in the piano roll | all |
| A note drawn in the piano roll | `drawn-note.spec.ts` | sounds once with the track | all |
| Alternatives take turns | `alternatives.spec.ts` | the dot follows the turns and the sound | all |
| Stop, while something is made | `stop-generating.spec.ts` | by the row, by the sas command | all |
| Stop, for fills, a transition and the chat | `stop-generating.spec.ts` | fills, a transition and the chat stop too | all |
| The tracks of a panel that is switched off | `other-tracks.spec.ts` | mute, solo, volume and delete by hand | all |
| A panel made by somebody else | `panel-by-others.spec.ts` | loads, is shown, makes a track | all |
| A panel that cannot load, taken away with Remove | `panel-by-others.spec.ts` | one that can't load says why and is removed | all |
| By keys alone | `panel-keyboard.spec.ts` | faders, mute, the order of the rows | all |

## 5. Effects and the Master

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| The Master's meter is lit as loud as it is, at every width of the window | `mix-by-hand.spec.ts` | meter is lit as loud as it is | all |
| The meter of each panel | `panel-meters.spec.ts` | meter moves with its sound | all |
| A plug-in effect on a track and on a panel, by mouse | `effects-by-hand.spec.ts` | is found, added, bypassed, moved and removed with the mouse | with a plug-in effect |
| Plug-in effects on the Master, by mouse | `effects-by-hand.spec.ts` | effects on the Master are for listening only | with a plug-in effect |
| The window of an effect on the Master, and Refresh after a plug-in was installed | `effects-by-hand.spec.ts` | Refresh finds a plug-in that was installed just now | with a plug-in effect |
| An instrument chosen in the drawer of a track, and its window | `hosted-synth.spec.ts` | it is chosen in the drawer of a track | with a plug-in instrument |
| Duck and wobble of a panel | `mix-by-hand.spec.ts` | the duck and the wobble of a panel | all |
| Volume, and what its label says | `mixer.spec.ts` | a track slider sounds as loud as its label says | all |
| Pan, Solo, Autopan | `playing.spec.ts` | a track panned by hand to one side | all |
| Plug-ins that are missing are named | `missing-plugins.spec.ts` | says by name what is missing | with a plug-in effect |

## 6. Transitions, Arranger, export and publishing

| What | Test file | Test | Runs on |
| --- | --- | --- | --- |
| The scene between two scenes, by its button | `by-hand.spec.ts` | a transition scene made | all |
| All missing transitions by one press | `last-buttons-by-hand.spec.ts` | all missing transitions are made by one press | all |
| Stems from other programs (WAV and FLAC, 44.1, 48 and 96 kHz, 16 and 24 bits) to a song with transitions | `stems-to-song.spec.ts` | stems from the disk sound as they are | all |
| Several transitions at the same time, one button for all, one of two stopped; finished ones are listened to meanwhile | `transitions-at-once.spec.ts` | each row has its own spinner | all |
| Inpaint, which is proposed first, with the chords on both sides; the preview bar: play, seek, mute | `inpaint-by-hand.spec.ts` | Inpaint is the default | all |
| Intros & Outros: a fade asks for nothing; an intro and an outro made by hand are in the song file and heard in the player; two transitions for one way, both in the file | `song-ends.spec.ts` | fades ask for nothing | all |
| An arranged song gives its player and the service whole scenes, equally loud until a level is set by hand | `whole-scenes.spec.ts` | resting tracks, fades, repeats and a pickup | all |
| Drum fill, riser, filter sweep and breakdown, after Save As, a part made anew and Freeze | `every-transition.spec.ts` | after Save As, a part made anew and Freeze | all |
| Loops: pairs, and six kinds of fade | `transitions-by-hand.spec.ts` | Loops: rows are paired | all |
| Synths and Bass: a bridge, a group that goes | `transitions-by-hand.spec.ts` | Synths and Bass: a bridge the model writes | all |
| A crossfade and a fade out are heard | `transitions.spec.ts` | a crossfade goes from one scene | all |
| Arranger: play, playhead, Stop | `playing.spec.ts` | the Arranger plays the arranged track | all |
| Arranger: sections moved, resized, split, copied, deleted, looped | `arranger-edits.spec.ts` | sections moved, resized, split | all |
| Arranger: one section goes round; a section is kept in the library | `last-buttons-by-hand.spec.ts` | one section of the song goes round | all |
| Animate: every card of the Arranger with every control of it | `animate-by-hand.spec.ts` | each one is added, set with every control | all |
| Arranger: copy, paste, join, cut | `menus-and-keys.spec.ts` | the Edit menu in the Arranger | all |
| Treatments | `treatments.spec.ts` | a placed one is selected, moved and deleted by hand | all |
| The preview between two scenes | `song-audition.spec.ts` | is heard between two bars of each scene | all |
| Export: every kind of file, a full disk | `export-dialog.spec.ts` | every kind of file | all |
| Export: what was chosen is in the files and still chosen the next time | `export-by-hand.spec.ts` | are in the files as they were chosen | all |
| Export: Cancel, and the next one is whole | `export-by-hand.spec.ts` | Cancel ends an export that runs | all |
| Export: a cancel leaves no half file | `export-failures.spec.ts` | leave no half file | all |
| Stems | `treatments.spec.ts` | is in the stems and the stem package | all |
| Export to Ableton Live | `ableton-export.spec.ts` | a scene, the whole project and the arrangement | macOS, Windows |
| Publish with its Glyphs, keep the link, take down | `song-publish.spec.ts` | the song arrives whole with its transition | all |
| The song file in the player that listeners have (the sound is judged only where `E2E_MINSTREL` names it) | `song-to-player.spec.ts` | are heard in the player, in order and without a hole | all |

## Another way than on the Web

- The sounds of the built-in synth are chosen on Desktop by the dice, the next of kin, favourites, bans and own presets on the track. The Web has a window with a list instead. This is on purpose.
- On Desktop a project gets another name by Save As. The menu has no Rename.

## No test by hand yet

- A sign-in that ran out
- These pages of Settings: general, tokens, agents
- A file that another program really holds while Studio saves: only Windows lets a program do that. `held-save.spec.ts` gives Studio the engine's message instead
- The bundle for a fault report on Windows and Linux: an engine built for tests keeps its logs elsewhere there, so the test waits for a shipped engine

## Tests that prove little

They are not counted above. They show that a tool answers, not that a musician gets what was asked for.

- `cli-ui-parity/query-smoke.spec.ts`: a tool that answers "no" passes.
- `cli-ui-parity/rack-tools.spec.ts`: needs Surge XT, and passes when no effect was loaded.
- `cli-ui-parity/workflows.spec.ts`: without an account it only checks that nothing half-made is left. `generated-tools.spec.ts` hears what such tools write.
