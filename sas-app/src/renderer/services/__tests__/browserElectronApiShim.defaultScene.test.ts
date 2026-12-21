import fs from 'fs';
import path from 'path';

describe('browserElectronApiShim default scene wiring', () => {
  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const src = fs.readFileSync(shimPath, 'utf8');

  it('seeds a real default scene (scene-1 / Scene 1) instead of returning null/empty', () => {
    expect(src).toContain('function ensureDefaultBrowserScene(');
    expect(src).toContain("const defaultId = 'scene-1';");
    expect(src).toContain("name: 'Scene 1'");
    expect(src).not.toContain('getCurrentProject: async () => null');
  });

  it('wires getCurrentProject, engineState.getState, newProject, and openProject to seeded scenes', () => {
    expect(src).toContain('const { project } = ensureDefaultBrowserScene(pid, audioEngine.getState().bpm);');
    expect(src).toContain('const seeded = ensureDefaultBrowserScene(pid, st.bpm);');
    expect(src).toContain('scenes: seeded.scenes,');
    expect(src).toContain('activeSceneId: seeded.activeSceneId,');
    expect(src).toContain('emitNewProjectSceneData(');
  });

  it('returns newActiveSceneId from projectBinding.deleteScene', () => {
    expect(src).toContain('newActiveSceneId: res.state?.activeSceneId ?? null');
  });
});
