/* eslint-disable @typescript-eslint/no-explicit-any */

const requireProjectAsync = jest.fn();

jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...a: any[]) => requireProjectAsync(...a),
}));

import { project_export } from '../project-integrity-tools';

describe('project_export tool', () => {
  beforeEach(() => {
    requireProjectAsync.mockReset();
    requireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'P1' } });
  });

  it('fails when no project is bound', async () => {
    requireProjectAsync.mockResolvedValue({
      ok: false,
      errorResult: { success: false, action: 'project_export', error: 'no_project_bound' },
    });
    const res = await project_export.handler({ outputPath: '/out/x.sasproj' });
    expect(res.success).toBe(false);
  });

});
