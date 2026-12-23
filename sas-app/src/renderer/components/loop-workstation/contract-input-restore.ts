/**
 * The text in the Contract field: what the musician typed and has not sent, or else the scene's stored description.
 *
 * What is typed belongs to one scene of one project. Scene ids repeat between projects, and a scene can be shown before its
 * project is known, so both decide. The field is filled again only when what it stands for changes:
 *
 * - another scene, or the same scene id in another project, is shown;
 * - the scene's Core contract view changes (Desktop: its session, ref, status or prompt);
 * - the scene has no Core contract view (Web) and its stored description changes, for example through the page API.
 *
 * Only a new description, sent here or by an agent, replaces what is typed. A description that is merely loaded does not.
 */
import type { CoreSceneContractView } from '../../../shared/types/core-scene-contract';
import { contractDraftOf, keepContractDraft, savedUnderNewName } from './contract-draft';

export interface ContractShown {
  /** null while it is not known which project is open. */
  projectId: string | null;
  sceneId: string | null;
  /** Desktop's view of the scene's description; null on Web. */
  view: CoreSceneContractView | null;
  stored: string;
}

/** What Web shows while no song is open: it is in no list, and a song made next takes its place. */
const EMPTY_START = 'browser-default';
const NOTHING: ContractShown = { projectId: null, sceneId: null, view: null, stored: '' };
const identity = (view: CoreSceneContractView | null): string | null => view && JSON.stringify([view.session, view.ref, view.status, view.prompt]);

/** The scene's description, or null while it is not loaded. */
function describedIn({ view, stored }: ContractShown): string | null {
  if (!view) return stored;
  return view.status === 'ready' ? view.prompt ?? '' : view.status === 'absent' ? '' : null;
}

export class ContractWords {
  private shown = NOTHING;
  /** The view the field was last filled for. One that goes away and comes back the same is not new. */
  private filledFor: string | null = null;
  /** The last description that was loaded for this scene. */
  private described: string | null = null;
  private typed: { projectId: string | null; sceneId: string | null; text: string } | null = null;

  /** The page shows this now. Answers what the field takes, or null when it stays as it is. */
  show(now: ContractShown): string | null {
    const was = this.shown;
    this.shown = now;
    const elsewhere = now.projectId !== was.projectId || now.sceneId !== was.sceneId;
    const view = identity(now.view);
    const viewChanged = view !== null && view !== this.filledFor;
    const storedChanged = view === null && (elsewhere || this.filledFor === null) && now.stored !== was.stored;
    if (!elsewhere && !viewChanged && !storedChanged) return null;

    const description = describedIn(now);
    const isNew = !elsewhere && description !== null && this.described !== null && description !== this.described;
    this.filledFor = view;
    this.described = elsewhere ? description : description ?? this.described;
    const words = this.goesOn(was, now) ? this.unsent(was) : null;
    if (words !== null) this.type(words);
    // Words that are the description now were sent.
    if (isNew || (description !== null && description === this.unsent(now))) this.type('');
    return this.unsent(now) ?? (now.sceneId ? now.stored : '');
  }

  /** The musician changed the field. */
  type(text: string): void {
    const { projectId, sceneId } = this.shown;
    this.typed = text.trim() ? { projectId, sceneId, text } : null;
    keepContractDraft(projectId, sceneId, text);
  }

  /** The same song under another id: it is known only now, it was made from the page's empty start, or it was saved under a new name. */
  private goesOn(was: ContractShown, now: ContractShown): boolean {
    if (now.projectId === null || now.projectId === was.projectId) return false;
    if (was.projectId === null) return was.sceneId === null || was.sceneId === now.sceneId;
    if (was.sceneId !== now.sceneId) return false;
    return was.projectId === EMPTY_START ? describedIn(now) === '' : savedUnderNewName();
  }

  private unsent({ projectId, sceneId }: ContractShown): string | null {
    const { typed } = this;
    if (typed && typed.projectId === projectId && typed.sceneId === sceneId) return typed.text;
    return contractDraftOf(projectId, sceneId);
  }
}
