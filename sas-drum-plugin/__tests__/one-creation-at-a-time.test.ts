/** Where the host asks for it, Create waits in Drums and in Synths while either of them makes something; elsewhere it does not. */
import { act, type ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import Synths from '../../sas-synth-plugin/index';
import Drums from '../index';

type Panel = ComponentType<never>;
const WAITS = 'Another part is being made. Wait until it is ready, or stop it.';
const note = { pitch: 60, startBeat: 0, durationBeats: 1 };

let drums: GeneratorStudio;
let synths: GeneratorStudio;
let thinking: () => number;

/** Both panels on one page, with two parts each that have words; the parts of Drums have notes when `made`. */
async function page(oneAtATime: boolean, made = false): Promise<void> {
  const more = {
    ...(oneAtATime ? { oneCreationAtATime: true } : {}),
    isSamplePackCurrent: async () => true, getSamplePackRoot: async () => '/drums', getSamplePackInstalledVersion: async () => '1',
    listAudioFiles: async () => ['/drums/kick/a.wav', '/drums/snare/a.wav'], readTextFile: async () => null,
    setTrackDrumKit: async () => undefined, groupTrackAlternatives: async () => undefined, getValidRoles: () => ['kick', 'snare'],
    classifyPresetCategory: async () => null,
  };
  drums = new GeneratorStudio(() => ({}), more);
  synths = new GeneratorStudio(() => ({}), more);
  for (const studio of [drums, synths]) for (const name of ['kick', 'snare']) {
    const { id, dbId } = studio.put(name);
    Object.assign(studio.data, { [`track:${dbId}:prompt`]: `a ${name}`, [`track:${dbId}:role`]: name });
    if (made && studio === drums) {
      Object.assign(studio.tracks.find((track) => track.id === id)!, { role: name, notes: [note] });
      studio.data[`track:${dbId}:samplePath`] = `/drums/${name}/a.wav`;
    }
  }
  const [a, b] = [drums.think(), synths.think()];
  thinking = () => a() + b();
  await drums.open(new Drums().getUIComponent() as Panel);
  await synths.open(new Synths().getUIComponent() as Panel);
}
/** The Create buttons of the page that can be pressed, and those that wait and say why. */
const create = (): { free: number; wait: number } => {
  const all = drums.all('[data-testid="sdk-generate-button"]') as HTMLButtonElement[];
  return { free: all.filter((button) => !button.disabled).length, wait: all.filter((button) => button.disabled && button.title === WAITS).length };
};
const buttons = (): HTMLElement[] => drums.all('[data-testid="sdk-generate-button"]');

beforeEach(() => { for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined); });
afterEach(async () => {
  for (const stop of drums.all('[data-testid="sdk-stop-generating"]')) await drums.press(stop); // what is still made would make the next test wait
  await drums.close(); await synths.close(); jest.restoreAllMocks();
});

it.each([['Drums', 0], ['Synths', 2]] as const)('a part made in %s lets all others wait, and Stop frees them', async (_, first) => {
  await page(true);
  expect(create()).toEqual({ free: 4, wait: 0 });
  await drums.press(buttons()[first]);
  expect(thinking()).toBe(1);
  expect(create()).toEqual({ free: 0, wait: 3 });
  // Enter in the words of another part is a press of Create too.
  for (const input of drums.all('[data-testid="sdk-prompt-input"]') as HTMLInputElement[]) {
    await drums.fire(input, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  await drums.settle();
  expect(thinking()).toBe(1);
  await drums.press('sdk-stop-generating');
  expect(thinking()).toBe(0);
  expect(create()).toEqual({ free: 4, wait: 0 });
});

it('two presses before the page has followed make one part, and the second is told why', async () => {
  await page(true);
  const [drum, , synth] = buttons();
  await act(async () => { drum.click(); synth.click(); }); // in one go, as two fingers do it
  await drums.settle();
  expect(thinking()).toBe(1);
  expect(synths.toasts).toEqual([WAITS]);
  expect(create().free).toBe(0);
});

it('a part that is made goes on when the panel shows another scene, and Create waits there too', async () => {
  await page(true);
  let fail = (_: Error): void => undefined;
  drums.give({ generateWithLLM: () => new Promise((_, no) => { fail = no; }) });
  await drums.press(buttons()[0]);
  drums.scene = 'chorus';
  await drums.sceneChanged(new Drums().getUIComponent() as Panel);
  expect(create().free).toBe(0);
  fail(new Error('the model is away'));
  await drums.settle();
  expect(create()).toEqual({ free: 4, wait: 0 });
});

it('a failure frees Create again', async () => {
  await page(true);
  drums.give({ generateWithLLM: async () => { throw new Error('the model is away'); } });
  await drums.press(buttons()[0]);
  expect(create()).toEqual({ free: 4, wait: 0 });
});

it('fills wait for a part, and parts for fills', async () => {
  await page(true, true);
  const cta = (): HTMLButtonElement => drums.at('drum-fills-cta') as HTMLButtonElement;
  await drums.press(buttons()[2]);
  expect([cta().disabled, cta().title]).toEqual([true, WAITS]);
  await drums.press('sdk-stop-generating');
  await drums.press(cta());
  expect(thinking()).toBe(1);
  expect(create()).toEqual({ free: 0, wait: 4 });
  await drums.press('sdk-stop-generating');
  expect(create()).toEqual({ free: 4, wait: 0 });
});

it('Create waits until all the fills are made and in their places', async () => {
  await page(true, true);
  const hit = (startBeat: number) => ({ pitch: 36, startBeat, durationBeats: 0.25, velocity: 100 });
  const answer = { name: 'Roll', lengthBars: 1, parts: [{ role: 'kick', notes: [hit(14), hit(15)] }] };
  drums.give({ generateWithLLM: async () => ({ content: JSON.stringify(answer) }), postProcessMidi: async (notes: unknown) => notes });
  const goOn = drums.hold('groupTrackAlternatives'); // the last step, after the last answer
  await drums.press('drum-fills-cta');
  await drums.wait(20);
  expect(drums.tracks.some(({ name }) => name.startsWith('Fill'))).toBe(true);
  expect(create().free).toBe(0);
  await goOn();
  expect(create()).toEqual({ free: 4, wait: 0 });
});

it('on a host that does not ask for it, parts are made side by side', async () => {
  await page(false);
  await drums.press(buttons()[0]);
  expect(create()).toEqual({ free: 3, wait: 0 });
  await drums.press(buttons()[1]);
  expect(thinking()).toBe(2);
});
