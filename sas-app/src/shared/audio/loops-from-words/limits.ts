/**
 * Every number that decides whether a loop is offered. They are first guesses, chosen on made-up sounds: real recordings
 * change the numbers here and nothing else.
 */
export const LIMITS = {
  /** The share of the attacks that must agree on one grid before a tempo is believed, 0 to 1. */
  steady: 0.7,
  /** A few attacks agree on some grid by chance: this many must, all of them on one. More of them may agree less well. */
  evidence: 14,
  /** Once the grid is known, this many tell where a loop lies on it. */
  leastHits: 4,
  /** How far off the beat a loop may lie. */
  offBeatMs: 15,
  /** A tempo this near is corrected by a stretch. Further away it is another tempo. */
  stretch: 0.02,
  /** A drift smaller than this over a whole loop, in seconds, needs no stretch. */
  drift: 0.002,
  /** Another chord must fit a bar this much better before the bar is called wrong. */
  wrongChord: 0.2,
  /** Above this, all twelve notes are about as loud: there are none to compare. */
  noNotes: 0.93,
  /** What another place or another pitch must gain before it is believed. */
  clearlyBetter: 0.08,

  /** So many loops are offered at most. */
  offered: 4,
  /** With fewer whole passes than this that match, one loop is put together from several. */
  wholeEnough: 2,

  /** Where one pass goes over into another, or a loop's end into its beginning: in seconds. */
  seam: 0.03,
  join: {
    seconds: 0.02,
    /** An attack this near to the bar line belongs to it, and the join ends before it. */
    near: 0.025,
    before: 0.0025,
    /** What is compared on both sides, up to the bar line. */
    window: 0.05,
    /** The two may differ by this much there, in dB. */
    level: 3,
    brightness: 4,
    /** Without an attack on the bar line, both must be this far below their bar: otherwise a note is held over the line. */
    quiet: 12,
  },

  /** How much sound is asked for, in seconds. The price is one for each request, whatever its length; a phone has to hold it. */
  recording: 90,
};
