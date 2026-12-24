# The first Play of a long song on Desktop

The Arranger plays each layer from a file that the engine renders once. In a new song none of these files is there yet. With 60 scenes of
four layers that is 240 files at about 24 to 33 ms each.

## Before

| Step | Time |
|---|---|
| Play is pressed; the page says "Preparing… plays when ready" | 0 s |
| Every layer of the song is rendered, one after the other | 5.6 to 7.9 s |
| The song begins | 5.7 to 8.0 s |

The musician heard nothing until then, although the first scene's four layers were there after a tenth of a second.

## Now

1. The layers are rendered in the order in which the song gets to them, from where Play begins, the ruler's loop included.
2. Play begins as soon as the rest will be there in time: for each layer, the time of all layers before it, taken at twice the slowest of the
   last eight, plus 1.5 s, must end before the bar in front of its section. Slow plug-ins therefore make Play wait longer, up to the whole song.
3. The rest is rendered while the song plays. After each section the engine takes the new files in; what sounds goes on.
4. A jump puts the layers at the new place first.
5. Should the song get to a layer that is not there yet, a notice names it, and it comes in as soon as it is ready.

An edit meanwhile ends that run, and the next one takes in what the edit changed. A scene that was edited before it was made is heard, and
exported, with its new notes only. Stop does not end it. An export waits for every layer.

## Measured (24 December 2026, a Mac, silent output device)

| Song | Play to first sound |
|---|---|
| 60 scenes of 1 s, 240 layers | 0.1 to 0.2 s, every layer heard in every scene |
| 6 scenes of 64 s, 24 layers | 0.6 to 0.7 s; Play again after a Stop: below 0.1 s |

`tests/e2e-electron/long-song-play.spec.ts` listens to both, and to a jump to the last scene right after Play.

## Not solved

- Each time files are taken in, the engine plans the whole song again. In the 60 scenes nothing was missing from the sound, but the cost on the
  audio thread was not measured.
- The notice for a late layer has a unit test only: no song here was slow enough to be late.
- Hosted plug-ins were not measured.
