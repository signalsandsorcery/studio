import { expect, type Page } from '@playwright/test';

type Bridge = { electronAPI: { projectBinding: {
  freezeScene(sceneId: string, unfreeze?: boolean): Promise<{
    success: boolean; error?: string; done?: string[]; skipped?: string[]; failed?: string[];
  }>;
  getSceneFreezeStates(): Promise<{ success: boolean; states?: Record<string, unknown> }>;
} } };

// Compare the labels as a set. Worker completion order is host dependent.
export async function exerciseFreezeBatch(page: Page, sceneId: string, names: string[]) {
  const apply = async (unfreeze: boolean, repeat: boolean) => {
    const result = await page.evaluate(({ id, thaw }) =>
      (window as unknown as Bridge).electronAPI.projectBinding.freezeScene(id, thaw), { id: sceneId, thaw: unfreeze });
    expect(result).toMatchObject({ success: true, failed: [] });
    expect(result.done?.slice().sort()).toEqual(repeat ? [] : names.slice().sort());
    expect(result.skipped?.slice().sort()).toEqual(repeat ? names.slice().sort() : []);
    const { success, states } = await page.evaluate(() =>
      (window as unknown as Bridge).electronAPI.projectBinding.getSceneFreezeStates());
    expect(success).toBe(true);
    expect(states?.[sceneId]).toEqual({ frozen: unfreeze ? 0 : names.length, freezable: names.length });
  };
  await apply(false, false);
  await apply(false, true);
  await apply(true, false);
}

export async function expectMissingSceneRefusal(page: Page) {
  const { before, result, after } = await page.evaluate(async () => {
    const api = (window as unknown as Bridge).electronAPI.projectBinding;
    const before = await api.getSceneFreezeStates();
    const result = await api.freezeScene('scene-missing');
    return { before, result, after: await api.getSceneFreezeStates() };
  });
  expect(before.success).toBe(true);
  expect.soft(result.success).toBe(false);
  expect.soft(result.error).toBeTruthy();
  expect(after).toEqual(before);
}
