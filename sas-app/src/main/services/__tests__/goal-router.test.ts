import { resolveGoalToTool } from '../goal-router';

describe('resolveGoalToTool', () => {
  it('routes "generate a bassline" to dsl_generate_midi with role=bass', () => {
    const r = resolveGoalToTool('generate a bassline');
    expect(r).not.toBeNull();
    if (!r) return;
    expect(r.tool).toBe('dsl_generate_midi');
    expect(r.role).toBe('bass');
  });

  it('routes "make me a beat" to make_beat (Phase 5C composite, more specific than compose_scene)', () => {
    const r = resolveGoalToTool('make me a chill lo-fi beat');
    expect(r?.tool).toBe('make_beat');
  });

  it('routes "compose a full scene" to compose_scene (no "make…beat" phrase)', () => {
    const r = resolveGoalToTool('compose a full scene with bass and keys');
    expect(r?.tool).toBe('compose_scene');
  });

  it('routes "transition to drop" to create_transition_scene (transition wins over compose)', () => {
    const r = resolveGoalToTool('add a transition to drop');
    expect(r?.tool).toBe('create_transition_scene');
  });

  it('routes drum-related goals to dsl_generate_drums', () => {
    const r = resolveGoalToTool('add some breakbeat drums');
    expect(r?.tool).toBe('dsl_generate_drums');
    expect(r?.role).toBe('drums');
  });

  it('routes "play the scene" to dsl_play', () => {
    const r = resolveGoalToTool('play the scene');
    expect(r?.tool).toBe('dsl_play');
  });

  it('returns null for goals with no matching keyword', () => {
    expect(resolveGoalToTool('quack')).toBeNull();
  });

  it('captures the matched keyword for diagnostics', () => {
    const r = resolveGoalToTool('add a melody');
    expect(r?.matched.keyword).toMatch(/melody/i);
  });

  // ── Phase 5C creative composites ──────────────────────────────────────

  it.each([
    ['summarize the project', 'summarize_project'],
    ['give me a summary', 'summarize_project'],
    ["what's going on in this project", 'summarize_project'],
  ])('routes %p to summarize_project', (goal, tool) => {
    expect(resolveGoalToTool(goal)?.tool).toBe(tool);
  });

  it.each([
    ['revise the bass', 'revise_track'],
    ['revise the keys to be jazzier', 'revise_track'],
    ['revise drums to swung 16ths', 'revise_track'],
  ])('routes %p to revise_track when a role is named', (goal, tool) => {
    expect(resolveGoalToTool(goal)?.tool).toBe(tool);
  });

  it('routes "revise the scene" to revise_scene', () => {
    expect(resolveGoalToTool('revise the scene')?.tool).toBe('revise_scene');
  });

  it('routes "tweak the scene" to revise_scene', () => {
    expect(resolveGoalToTool('tweak the scene')?.tool).toBe('revise_scene');
  });

  it.each([
    'make me a chill lo-fi beat',
    'make a dark techno beat',
    'give me a beat',
  ])('routes %p to make_beat', (goal) => {
    expect(resolveGoalToTool(goal)?.tool).toBe('make_beat');
  });
});
