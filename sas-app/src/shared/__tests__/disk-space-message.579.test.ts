/**
 * #579 (D-872): the one "disk too full" wording: the requirement (free space, with numbers when known), the remedy,
 * and the System requirements link.
 */
import { coreDiskSpace, diskSpaceMessage, formatDiskBytes, isDiskFullText, parseRenderDiskSpace } from '../disk-space-message';
import { SYSTEM_REQUIREMENTS_URL } from '../constants/system-requirements';

describe('#579 disk-space message', () => {
  it('names what needs the space, the numbers, the remedy and the System requirements link', () => {
    expect(diskSpaceMessage('render this audio', 2_400_000_000, 350_000_000)).toBe(
      'Not enough free disk space to render this audio. It needs about 2.4 GB, and only 350 MB is free. ' +
        'Free up space on the disk (empty the Trash, or delete old renders, exports and downloads you no longer need), then try again. ' +
        `System requirements: ${SYSTEM_REQUIREMENTS_URL}`
    );
  });
  it('without numbers it still names the requirement and the remedy', () => {
    const m = diskSpaceMessage('export the arrangement');
    expect(m).toMatch(/^Not enough free disk space to export the arrangement\. Free up space on the disk/);
    expect(m).not.toContain('It needs');
    expect(diskSpaceMessage('x', 1e9, null)).toContain('It needs about 1.0 GB.');
  });
  it('sizes read as Finder shows them', () => {
    expect(formatDiskBytes(268_435_456)).toBe('268 MB');
    expect(formatDiskBytes(1)).toBe('1 MB');
    expect(formatDiskBytes(12_345_678_901)).toBe('12.3 GB');
  });
  it('tells the OS "disk full" errors apart from other failures', () => {
    expect(isDiskFullText('No space left on device (os error 28)')).toBe(true);
    expect(isDiskFullText("ENOSPC: no space left on device, write")).toBe(true);
    expect(isDiskFullText('There is not enough space on the disk. (os error 112)')).toBe(true);
    expect(isDiskFullText('Es steht nicht genug Speicherplatz auf dem Datenträger zur Verfügung. (os error 112)')).toBe(true);
    expect(isDiskFullText('Permission denied (os error 13)')).toBe(false);
    expect(isDiskFullText('Access is denied. (os error 5)')).toBe(false);
    expect(isDiskFullText('os error 280')).toBe(false);
    expect(isDiskFullText(undefined)).toBe(false);
  });
  it("reads the engine's RENDER_DISK_SPACE numbers", () => {
    expect(parseRenderDiskSpace('Not enough disk space to render: 300000000 bytes needed, 1000 free')).toEqual({ need: 300000000, free: 1000 });
    expect(parseRenderDiskSpace('something else')).toBeNull();
  });
  it("core S-579: the code is the contract; the sizes come from details, else (an older core) from the words", () => {
    expect(coreDiskSpace('RENDER_DISK_SPACE', { why: 'noSpace', neededBytes: 5, freeBytes: 2 }, 'x')).toEqual({ need: 5, free: 2 });
    expect(coreDiskSpace('RENDER_DISK_SPACE', { why: 'noSpace' }, 'the disk filled up')).toEqual({});
    expect(coreDiskSpace('RENDER_DISK_SPACE', undefined, 'Not enough disk space to render: 300 bytes needed, 10 free')).toEqual({ need: 300, free: 10 });
    expect(coreDiskSpace('WRITE_FAILED', { why: 'noSpace' }, 'No space left on device')).toBeNull();
    expect(coreDiskSpace(undefined, null, undefined)).toBeNull();
  });
});
