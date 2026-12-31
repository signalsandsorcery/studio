/** Where a take is that is not on its track. */
export const TAKE_KEPT = 'It is kept under "Recorded takes".';

/** A project that takes no more changes, whether its engine says so or Studio itself, which does not ask the engine again. */
export const TAKE_NO_MORE_CHANGES = `The take could not be added, because this project takes no more changes. ${TAKE_KEPT} Save As… keeps everything in a copy, and the take can be added there.`;

/** A take that the project's folder does not take now: it may later, and another place does at once. */
export const TAKE_NOT_WRITTEN = `The take could not be written into the project. ${TAKE_KEPT} Make sure that the project's disk is connected and may be written, then try again. Or Save As… keeps everything in another place, and the take can be added there.`;
