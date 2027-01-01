import * as fs from 'fs';
import * as path from 'path';

import { isSasprojectPath, projectPathToOpen, SASPROJECT_EXTENSION } from '../project-ref';

describe('a pick inside a project means the project', () => {
  it.each([
    ['/m/Song.sasproject/project.json', '/m/Song.sasproject'],
    ['/m/Song.sasproject/audio', '/m/Song.sasproject'],
    ['/m/Song.sasproject/clips/a/b.wav', '/m/Song.sasproject'],
    ['/m/Song.SASPROJECT/audio/', '/m/Song.SASPROJECT'],
    ['C:\\m\\Song.sasproject\\project.json', 'C:\\m\\Song.sasproject'],
    ['/m/Outer.sasproject/x/Inner.sasproject/audio', '/m/Outer.sasproject/x/Inner.sasproject'],
  ])('%s', (picked, project) => {
    expect(projectPathToOpen(picked)).toBe(project);
  });

  it.each([
    '/m/Song.sasproject', '/m/Song.sasproject/', '/m/Outer.sasproject/x/Inner.sasproject',
    '/m/Song.sasproject/exports/Copy.sasproject.zip', '/m/Song.sasproject/exports/Copy.sasplay', '/m/Song.sasproject/Old.sas',
    '/m/Songs', '/m/Songs/project.json', '/m/.sasproject/project.json', '/m/Song.sasproject.bak/project.json', '/', '',
  ])('%s stays as picked', (picked) => {
    expect(projectPathToOpen(picked)).toBe(picked);
  });
});

describe('the Mac app tells the system that a project is one item', () => {
  it('declares the extension the app uses as a package, and owns it', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../../package.json'), 'utf8'));
    const { UTExportedTypeDeclarations: types, CFBundleDocumentTypes: documents } = pkg.build.mac.extendInfo;
    expect(types).toHaveLength(1);
    expect(types[0].UTTypeTagSpecification['public.filename-extension']).toEqual([SASPROJECT_EXTENSION]);
    expect(types[0].UTTypeConformsTo).toContain('com.apple.package');
    // macOS looks a file filter's extension up among data types only: without this one, a filter for `sasproject` does not
    // match a project, and the Open window could show it greyed out.
    expect(types[0].UTTypeConformsTo).toContain('public.data');
    expect(documents).toEqual([expect.objectContaining({ LSTypeIsPackage: true, LSHandlerRank: 'Owner', LSItemContentTypes: [types[0].UTTypeIdentifier] })]);
    expect(isSasprojectPath(`Song.${SASPROJECT_EXTENSION}`)).toBe(true);
  });
});
