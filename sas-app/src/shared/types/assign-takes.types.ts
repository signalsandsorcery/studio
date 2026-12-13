/**
 * S-318 / S-320 (lyrics per verse, design note 2 §2 / §3.3) — "Takes": what the arranger's button, the IPC
 * (`arrangement:assignTakes`) and the agent tool (arrangement_assign_takes) ask for and answer.
 *
 * A scene's TAKES are an alternatives group (tracks.alt_group_id / alt_group_order, one UNIT per take — e.g.
 * one Synth V take per stanza). Since contract 0.11.0 (S-319) they play one per instance by themselves: the
 * k-th instance of the scene, in timeline order, plays take k (wrapping), unless the instance PICKS a take.
 * The tool puts a scope back to that automatic order (clearing picks), or pins / unpins one instance's take.
 * Every run also drops dead picks (of a group that no longer has 2+ takes) on the instances it covers.
 */

export interface AssignTakesRequest {
  /** false = a dry run: plan only, change nothing. Default true. */
  apply?: boolean;
  /** Only this scene (catalog scene id). Default: every arranged scene that has takes. */
  sceneId?: string;
  /**
   * Only this alternatives group. Default: every group of the scene(s). null = no live group (a layer that
   * is not a take was named): only dead picks are dropped.
   */
  groupId?: string | null;
  /** One instance: pin its take (`take` N) or put it back to its position's take (`take` 'auto', the default). */
  instanceId?: string;
  /** With `instanceId`: the 1-based take to pin there, or 'auto'. */
  take?: number | 'auto';
}

/** One instance of a scene and the take it plays (after the change). */
export interface AssignTakesInstance {
  instanceId: string;
  /** "Verse 2" (the instance's own label when it has one). */
  label: string;
  /** 1-based position among the scene's instances, in timeline order. */
  ordinal: number;
  /** 1-based take (unit) it plays. */
  take: number;
  /** Pinned by an explicit pick (else it plays its position's take). */
  picked: boolean;
  /** This run changed its pick. */
  changed: boolean;
}

/** One alternatives group of one scene. */
export interface AssignTakesGroup {
  sceneId: string;
  sceneName: string;
  groupId: string;
  /** How many takes (units) the group has. */
  takes: number;
  instances: AssignTakesInstance[];
}

export interface AssignTakesOutcome {
  /**
   * applied: the ops were applied (one undo step) · already-assigned: nothing to change (dry run or not) ·
   * planned: a dry run that would change something · nothing-to-assign: no group of 2+ takes in scope and
   * nothing to drop.
   */
  status: 'applied' | 'already-assigned' | 'planned' | 'nothing-to-assign';
  groups: AssignTakesGroup[];
  /** Ops applied (0 unless applied). */
  applied: number;
  /** Ops the arrangement refused (with reasons). */
  dropped: Array<{ op: string; reason: string }>;
  /** Dead picks dropped (or that a dry run would drop): picks of a group that no longer has 2+ takes. */
  pruned: number;
  /** One line for people: "Takes play by position — Verse: takes 1 · 2 · 3." */
  summary: string;
}
