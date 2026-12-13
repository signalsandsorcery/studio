/**
 * @jest-environment node
 *
 * Contract 0.3.0: the local catalog marks mix-assets palette stems with
 * CatalogTrack.assetKind (from the plugin's `track:<id>:mixAsset` metadata),
 * scene-scoped and project-scoped; malformed / unknown kinds stay untagged.
 */
import { buildSceneCatalog } from '../arrangement-catalog';
import { MIX_ASSETS_PLUGIN_ID } from '../mix-asset-tags';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;
beforeEach(async () => {
  p = await seedArrangerProject('asset-kind');
});
afterEach(() => p.destroy());

function tag(projectId: string, sceneId: string, trackId: string, value: string): void {
  p.db
    .prepare(`INSERT INTO plugin_data (plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, 'scene', ?, ?, ?)`)
    .run(MIX_ASSETS_PLUGIN_ID, projectId, sceneId, `track:${trackId}:mixAsset`, value);
}

it('tags mix-assets tracks with their kind; everything else stays untagged', () => {
  tag(p.projectId, p.sceneA, p.tracks.a2, JSON.stringify({ kind: 'riser', sampleName: 'Up 8' }));
  tag(p.projectId, p.sceneB, p.tracks.b1, JSON.stringify({ kind: 'laser' })); // unknown kind
  tag(p.projectId, p.sceneA, p.tracks.a1, '{not json'); // malformed
  tag(p.otherProjectId, p.sceneA, p.tracks.loop, JSON.stringify({ kind: 'hit' })); // another project

  const kinds = Object.fromEntries(buildSceneCatalog(p.db, p.projectId).tracks.map((t) => [String(t.id), t.assetKind ?? null]));
  expect(kinds).toEqual({ [p.tracks.a1]: null, [p.tracks.a2]: 'riser', [p.tracks.loop]: null, [p.tracks.b1]: null });
});
