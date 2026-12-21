import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

test('Grimoire plays real drum and pitched samples with no oscillator substitution @web', async ({webContext, webLabUrl}) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the bundled Web sample library');
  const page = await webContext.newPage();
  const downloads: string[] = [];
  page.on('response', r => {
    const url = new URL(r.url());
    if (url.pathname.includes('/sampler/') && url.pathname.endsWith('.wav') && r.ok()) downloads.push(url.pathname);
  });
  const errors = await launchStudio(page, {url: webLabUrl, e2eTestMode:true, dismissModal:false});
  await page.waitForFunction(() => !!window.electronAPI?.binding);
  const result = await page.evaluate(async () => {
    type Folder = {categoryId:string; subdir:string; manifest:{zones:{sample:string}[]}};
    const api = window.electronAPI as unknown as {
      binding: { newProject(p:{name:string}):Promise<{success:boolean}> };
      pluginHost: { invoke<T>(id:string,method:string,args:unknown[]):Promise<T> };
      engine: {play():Promise<{success:boolean}>;stop():Promise<unknown>};
      masterMonitor: {getLevels():Promise<{left:number;right:number}>};
      trackControl: {setMute(id:string,mute:boolean):Promise<unknown>};
    };
    if (!(await api.binding.newProject({name:'WASM samples'})).success) throw Error('New project failed');
    const root = 'opfs://browser-packs';
    const instrument = '@signalsandsorcery/instrument-generator';
    const drum = '@signalsandsorcery/drum-generator';
    const invoke = api.pluginHost.invoke.bind(api.pluginHost);
    const library = await invoke<{folders:Folder[]}>(instrument,'scanInstrumentLibrary',[root]);
    const files = await invoke<string[]>(drum,'listAudioFiles',[root]);
    const categories = new Set(files.map(f => f.split('/').at(-2)));
    let oscillators = 0;
    const original = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function() { oscillators++; return original.call(this); };
    const audio = (window as unknown as {__SAS_BROWSER_AUDIO__:{setMetronomeEnabled(v:boolean):void}}).__SAS_BROWSER_AUDIO__;
    audio.setMetronomeEnabled(false);
    const peaks:number[] = [];
    for (const folder of [null,...library.folders]) {
      const pid = folder ? instrument : drum;
      const {id} = await invoke<{id:string}>(pid,'createTrack',[{name:'WASM',role:folder?.categoryId ?? 'kick'}]);
      const path = folder ? [root,folder.categoryId,folder.subdir,folder.manifest.zones[0].sample].join('/')
        : files.find(f=>f.includes('/kick/'));
      if (!path) throw Error('Missing sample');
      await invoke(pid,'writeMidiClip',[id,{notes:[{pitch:60,startBeat:0,durationBeats:1,velocity:110}]}]);
      if (folder) await invoke(pid,'setTrackInstrumentSampler',[id,{zones:[{samplePath:path}]}]);
      else await invoke(pid,'setTrackDrumKit',[id,{samplePath:path}]);
      if (!(await api.engine.play()).success) throw Error('Sample playback failed');
      let peak=0;
      for (let i=0;i<15;i++){
        await new Promise(resolve=>setTimeout(resolve,25));
        const {left,right}=await api.masterMonitor.getLevels();
        peak=Math.max(peak,left,right);
      }
      peaks.push(peak);
      await api.engine.stop();
      await api.trackControl.setMute(id,true);
    }
    return {peaks, oscillators, categories:categories.size, roles:library.folders.map(f=>f.categoryId).sort()};
  });
  expect(result.categories).toBe(24);
  expect(result.roles).toEqual(['flute','flute','keys','keys']);
  expect(result.peaks).toHaveLength(5);
  expect(result.peaks.every(n=>Number.isFinite(n) && n>0.0001)).toBe(true);
  expect(result.oscillators).toBe(0);
  expect(new Set(downloads).size).toBe(5);
  await errors.assertClean();
});
