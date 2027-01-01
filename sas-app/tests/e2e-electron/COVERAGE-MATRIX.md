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
| A project in a cloud folder: Cancel, a copy on this computer, the copy made before | `cloud-folder-project.spec.ts` | is copied here and opened with one press | all |
| Edits set aside for a missing sound: listed, brought back once it is there, taken out by one Undo | `set-aside-edits.spec.ts` | a sound that was missing is there again | all |
