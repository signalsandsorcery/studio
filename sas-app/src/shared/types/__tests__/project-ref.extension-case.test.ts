import { isSasprojectPath, sasprojectFolderName } from '../project-ref';

describe('the project extension is compared in one place, ASCII case-blind', () => {
  it.each(['X.sasproject', 'X.SASPROJECT', 'X.SasProject', '/m/X.SASPROJECT/', 'C:\\m\\X.SasProject', 'Twice.sasproject.SASPROJECT'])('%s is a project', (p) => {
    expect(isSasprojectPath(p)).toBe(true);
  });

  it.each(['.SASPROJECT', '.sasproject', 'X.sasprojec', 'X.sasprojectx', 'X sasproject', 'X.SASPROJECT.txt', 'X.\u017fa\u017fproject', 'X.sasproje\u212at', ''])('%s is not', (p) => {
    expect(isSasprojectPath(p)).toBe(false);
  });

  it('the folder name without the extension keeps the letters before it as written', () => {
    expect(sasprojectFolderName('/m/Song.SASPROJECT')).toBe('Song');
    expect(sasprojectFolderName('/m/SONG.SasProject/')).toBe('SONG');
    expect(sasprojectFolderName('/m/Song.sasproject')).toBe('Song');
    expect(sasprojectFolderName('/m/v1.2.final.sasproject')).toBe('v1.2.final');
    expect(sasprojectFolderName('/m/Song.txt')).toBe('Song.txt');
  });
});
