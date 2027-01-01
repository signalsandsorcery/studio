/** The transitions between the scenes of the arrangement: made by the account's service, any number chosen for each way from a scene to another. */
import type { TransitionType } from '../sasplay/song-bridge';
import type { ArrangementIpcReply } from './arrangement-editor.types';

/** A kind that suits the two scenes, and why. */
export interface TransitionProposal { type: TransitionType; bars: number; why: string }

export interface TransitionOption {
  id: string;
  type: TransitionType;
  bars: number;
  /** Something to listen for. */
  note?: string;
  /** Its two scenes sound different now than when it was made. */
  changed?: true;
}

/** The way from one scene to another, or between silence and a scene. */
export interface TransitionPair {
  /** The two scenes' ids (or SILENCE>scene / scene>SILENCE for intros and outros). */
  id: string;
  from: string;
  to: string;
  /** Whether this way sits between two scenes, opens a scene from silence, or resolves a scene into silence. */
  edge?: 'between' | 'intro' | 'outro';
  /** How often the song goes this way. The other ways are for a listener who jumps. */
  inSong: number;
  /** Why no transition can be made here. */
  blocked?: string;
  /** How many bars a transition here can have. */
  bars: number[];
  /** The kinds that suit the two scenes, the best one first. */
  proposals: TransitionProposal[];
  made: TransitionOption[];
  /**
   * Those that go into the song file, in the order of `made`: with several a player takes another one each time, and one that
   * knows only one takes the first. None: the song goes on as it is arranged, and a listener's jump fades.
   */
  chosen: string[];
}

export interface TransitionPairList {
  /** Which scenes these are of: another project's answer is not shown. */
  projectId: string;
  pairs: TransitionPair[];
  /** Intros (Silence → Scene) and outros (Scene → Silence) for each scene in the song. */
  ends?: TransitionPair[];
  /** Scenes of the project that the arrangement does not use. */
  notInSong: string[];
  /** How many more can be made today, when the service has said it. */
  left: number | null;
  signedIn: boolean;
  /** The ways that one is being made for just now, or that wait for their turn. */
  making: string[];
}

/** Without a kind the first proposal is made. `instead`: the new one is chosen in the place of this one, which stays in the list. */
export interface TransitionWish { pair: string; type?: TransitionType; bars?: number; instead?: string }

/** `done` of the `of` that were asked for together are made. An empty message: nothing more happens for this way. */
export interface TransitionProgress {
  pair: string;
  message: string;
  done: number;
  of: number;
  /** All ways that one is being made for now, whoever asked for them. */
  making: string[];
}

export interface TransitionsMade { list: TransitionPairList; made: { pair: string; option: string }[] }

/** What the Transitions tab works with, on Web and on Desktop. */
export interface SceneTransitions {
  list(): Promise<ArrangementIpcReply<TransitionPairList>>;
  /**
   * Some at the same time, and more may be asked for meanwhile, only not for a way that one is being made for. Each counts against
   * the account's day. When one fails no further one is begun, and those that are made stay.
   */
  make(wishes: TransitionWish[]): Promise<ArrangementIpcReply<TransitionsMade>>;
  /** The one for this way, or all of them. */
  stop(pair?: string): Promise<void>;
  /** All that are chosen for this way from now on. An empty list: none. */
  choose(pair: string, options: readonly string[]): Promise<ArrangementIpcReply<TransitionPairList>>;
  remove(option: string): Promise<ArrangementIpcReply<TransitionPairList>>;
  /** A WAV file: two bars before, the transition, two bars after. */
  sound(option: string): Promise<ArrangementIpcReply<Uint8Array<ArrayBuffer>>>;
  onProgress(callback: (progress: TransitionProgress) => void): () => void;
  /** Something was made, chosen or removed, by whomever. */
  onChanged(callback: () => void): () => void;
}
