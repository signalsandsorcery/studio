import { expect, test } from '../e2e-electron/fixtures/web-fixture';

test('logout and account changes isolate Web projects, scenes, tracks and cached values', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const origin = new URL(webLabUrl).origin;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/studio')) return route.continue();
    if (url.pathname === '/s/_/config.json') {
      return route.fulfill({ json: { clerk: { scriptUrl: '/fixture.js', publishableKey: 'fixture' } } });
    }
    if (url.pathname === '/fixture.js') {
      return route.fulfill({ contentType: 'application/javascript', body: `
        let listener;
        window.switchFixture = id => {
          sessionStorage.setItem('fixtureId', id);
          window.Clerk.user = id ? { id } : null;
          listener();
        };
        window.Clerk = {
          async load() {
            await new Promise(resolve => setTimeout(resolve, 75));
            const id = sessionStorage.getItem('fixtureId') ?? 'alice';
            this.user = id ? { id } : null;
          },
          addListener(fn) { listener = fn; },
          session: { getToken: async () => window.Clerk.user?.id },
          signOut: async () => window.switchFixture('')
        };
      ` });
    }
    if (url.pathname === '/v1/me') {
      return route.fulfill({ json: { id: route.request().headers().authorization?.split(' ')[1], plan: 'free' } });
    }
    // Exercise the local project fallback even while signed in.
    return route.fulfill({ status: 503, json: {} });
  });
  await page.addInitScript(() => {
    window.__E2E_TEST_MODE__ = true;
    if (!localStorage.getItem('sas-browser-projects')) {
      localStorage.setItem('sas-browser-projects', JSON.stringify([{ id: 'legacy', name: 'Unattributed' }]));
      localStorage.setItem('sas-browser-active-project', 'legacy');
    }
  });
  const ready = () => page.waitForFunction(() => !!window.electronAPI?.binding, undefined, { timeout: 10000 });
  const change = async (id: string) => {
    const reload = page.waitForEvent('load');
    await page.evaluate(next => {
      if (next) (window as unknown as { switchFixture(id: string): void }).switchFixture(next);
      else void window.electronAPI.auth.clerkLogout();
    }, id);
    await reload;
    await ready();
  };
  const snapshot = () => page.evaluate(async () => {
    const api = window.electronAPI;
    const state = await api.binding.getState();
    return {
      active: state.boundProject?.projectName ?? null,
      projects: (await api.binding.listProjects()).projects.map(p => p.name),
      tracks: (await api.projectBinding.getTracks()).tracks.map(t => t.name),
      marker: await api.store.get('fixtureMarker'),
      scenes: JSON.stringify((await api.projectBinding.getCurrentProject()).project?.scenes),
    };
  });
  const empty = async () => {
    const state = await snapshot();
    expect(state).toMatchObject({ active: null, projects: [], tracks: [], marker: null });
    expect(state.scenes).not.toContain('AliceScene');
  };
  await page.goto(webLabUrl);
  await ready();
  await empty();
  await page.evaluate(async () => {
    const api = window.electronAPI;
    await api.binding.newProject({ name: 'AliceProject' });
    await api.projectBinding.createScene('AliceScene');
    await api.pluginHost.invoke('drum-machine', 'addTrack', [{ name: 'AliceTrack' }]);
    await api.store.set('fixtureMarker', 'AliceKV');
  });
  const alice = await snapshot();
  expect(alice).toMatchObject({ active: 'AliceProject', tracks: ['AliceTrack'], marker: 'AliceKV' });
  expect(alice.scenes).toContain('AliceScene');
  await change('');
  await empty();
  await change('bob');
  await empty();
  await page.evaluate(() => window.electronAPI.binding.newProject({ name: 'BobProject' }));
  expect((await snapshot()).active).toBe('BobProject');
  await change('alice');
  expect(await snapshot()).toEqual(alice);
  expect(await page.evaluate(() => localStorage.getItem('sas-browser-active-project'))).toBe('legacy');
});
