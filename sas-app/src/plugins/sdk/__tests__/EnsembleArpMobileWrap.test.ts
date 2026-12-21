import fs from 'node:fs';
import path from 'node:path';

describe('Ensemble & Arp group headers 390px mobile wrap', () => {
  const repoRoot = path.resolve(__dirname, '../../../../..');

  it('EnsembleGeneratorPanel group header uses flex-wrap sm:flex-nowrap and min-w-[140px] sm:min-w-0', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'sas-ensemble-plugin/EnsembleGeneratorPanel.tsx'),
      'utf8',
    );
    expect(src).toContain('flex flex-wrap sm:flex-nowrap items-center gap-1.5 px-2 py-1.5 border-b border-sas-border');
    expect(src).toContain('flex-1 min-w-[140px] sm:min-w-0 bg-sas-panel');
  });

  it('ArpGeneratorPanel group header uses flex-wrap sm:flex-nowrap and min-w-[140px] sm:min-w-0', () => {
    const src = fs.readFileSync(
      path.join(repoRoot, 'sas-arpeggiator-plugin/ArpGeneratorPanel.tsx'),
      'utf8',
    );
    expect(src).toContain('flex flex-wrap sm:flex-nowrap items-center gap-1.5 px-2 py-1.5 border-b border-sas-border');
    expect(src).toContain('flex-1 min-w-[140px] sm:min-w-0 bg-sas-panel');
  });
});
