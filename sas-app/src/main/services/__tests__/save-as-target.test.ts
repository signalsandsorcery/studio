/**
 * Save As: when `replace` may be passed to the core (ADR 0006 C-7 amendment 3, the app half). The rule under test:
 * `replace: true` only when the user confirmed that exact final path.
 */

import { replaceQuestion, resolveSaveAsTarget, SAVE_AS_DIALOG_PROPERTIES, type SaveAsTargetDeps } from '../save-as-target';
import { noticeBanner, INFORMATIONAL_NOTICE_REASONS } from '../core-project-notices';
import { saveAsReplaceRefusalMessage } from '../core-project-session';

function deps(existing: string[], answer: boolean | null = null): SaveAsTargetDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    exists: async (target) => existing.includes(target),
    confirmReplace: async (target) => {
      asked.push(target);
      if (answer === null) throw new Error(`asked about ${target}: nobody should have been asked`);
      return answer;
    },
  };
}

describe('resolveSaveAsTarget', () => {
  it('a name that holds nothing is a plain Save As: never a replace, nobody asked', async () => {
    const d = deps([]);
    expect(await resolveSaveAsTarget('/m/New.sasproject', d)).toEqual({ ok: true, target: '/m/New.sasproject', replace: false });
    expect(await resolveSaveAsTarget('/m/New', d)).toEqual({ ok: true, target: '/m/New.sasproject', replace: false });
    expect(d.asked).toEqual([]);
  });

  it("an existing project at the exact path the OS dialog returned: its own question was the user's yes", async () => {
    const d = deps(['/m/Song.sasproject']);
    expect(await resolveSaveAsTarget('/m/Song.sasproject', d)).toEqual({ ok: true, target: '/m/Song.sasproject', replace: true });
    expect(d.asked).toEqual([]);
  });

  it('the extension gap: the app appended .sasproject and the longer name exists, so it asks its own question', async () => {
    const yes = deps(['/m/Song.sasproject'], true);
    expect(await resolveSaveAsTarget('/m/Song', yes)).toEqual({ ok: true, target: '/m/Song.sasproject', replace: true });
    expect(yes.asked).toEqual(['/m/Song.sasproject']);
    const no = deps(['/m/Song.sasproject'], false);
    expect(await resolveSaveAsTarget('/m/Song', no)).toEqual({ ok: false, cancelled: true });
    expect(no.asked).toEqual(['/m/Song.sasproject']);
  });

  it('what the dialog confirmed is not carried to another name: only the final path counts', async () => {
    // The dialog asked about "/m/Song" (a plain file there); the project "/m/Song.sasproject" is another thing.
    const d = deps(['/m/Song', '/m/Song.sasproject'], false);
    expect(await resolveSaveAsTarget('/m/Song', d)).toEqual({ ok: false, cancelled: true });
    // A name that only looks like the extension is not it: the app appends, so that name is not the final one.
    const near = deps(['/m/Song.sasprojec']);
    expect(await resolveSaveAsTarget('/m/Song.sasprojec', near)).toEqual({ ok: true, target: '/m/Song.sasprojec.sasproject', replace: false });
  });

  it.each(['X.SASPROJECT', 'X.SasProject'])('the extension in any ASCII case is the extension: %s is never appended to and never renamed', async (file) => {
    const full = `/m/${file}`;
    // Save As onto a free name: the name as picked.
    const free = deps([]);
    expect(await resolveSaveAsTarget(full, free)).toEqual({ ok: true, target: full, replace: false });
    // Replace: the OS dialog confirmed this exact name, so nobody is asked again and the target is that folder.
    const there = deps([full]);
    expect(await resolveSaveAsTarget(full, there)).toEqual({ ok: true, target: full, replace: true });
    expect(there.asked).toEqual([]);
    // The lower-case spelling beside it is another name: what is at one says nothing about the other.
    const other = deps([`/m/X.sasproject`]);
    expect(await resolveSaveAsTarget(full, other)).toEqual({ ok: true, target: full, replace: false });
    expect(other.asked).toEqual([]);
  });

  it('the earlier ending is replaced, and the app asks about the name it writes', async () => {
    const there = deps(['/m/Song.sasproject'], true);
    expect(await resolveSaveAsTarget('/m/Song.sasproj', there)).toEqual({ ok: true, target: '/m/Song.sasproject', replace: true });
    expect(there.asked).toEqual(['/m/Song.sasproject']);
  });

  it('awkward names are judged as written: spaces, dots, both Unicode normal forms', async () => {
    for (const name of ['Two  words', ' lead and trail ', 'Ends with a dot.', 'v1.2.final', 'Caf\u00e9 \u00c5', 'Cafe\u0301 A\u030a']) {
      const full = `/m/${name}.sasproject`;
      expect(await resolveSaveAsTarget(full, deps([full]))).toEqual({ ok: true, target: full, replace: true });
      expect(await resolveSaveAsTarget(full, deps([]))).toEqual({ ok: true, target: full, replace: false });
      const asked = deps([full], true);
      expect(await resolveSaveAsTarget(`/m/${name}`, asked)).toEqual({ ok: true, target: full, replace: true });
      expect(asked.asked).toEqual([full]);
    }
  });

  it('the question names the project and its folder; Cancel is the second button', () => {
    expect(replaceQuestion('/Users/x/Music/Night Train.sasproject')).toEqual({
      message: '“Night Train.sasproject” already exists. Do you want to replace it?',
      detail: 'A project with the same name already exists in “Music”. Replacing it deletes the project that is there now.',
      buttons: ['Replace', 'Cancel'],
    });
  });

  it('the picker asks Linux to confirm an existing name', () => {
    expect([...SAVE_AS_DIALOG_PROPERTIES]).toEqual(['showOverwriteConfirmation']);
  });
});

describe('the words of a replace that did not happen', () => {
  it('each refusal says what became of the project at the name', () => {
    expect(saveAsReplaceRefusalMessage('SAVE_AS_TARGET_OPEN', { path: '/m/A.sasproject', why: 'the target is open (process 41 on mini holds its lock)' }))
      .toBe('That project is open in another window or app, so it was not replaced. Close it there first, or choose another name.');
    expect(saveAsReplaceRefusalMessage('SAVE_AS_TARGET_OPEN', { path: '/m/A.sasproject', why: 'the target is the open project itself (project.save saves it)' }))
      .toBe('That is the project you have open now. Use Save to save it, or choose another name for the copy.');
    expect(saveAsReplaceRefusalMessage('SAVE_AS_REPLACE_UNSUPPORTED', { path: '/m/A.sasproject', why: 'no swap' }))
      .toBe("A project can't be replaced safely on this disk or system yet, so nothing was changed. Choose another name.");
    expect(saveAsReplaceRefusalMessage('PROJECT_FILESYSTEM', { path: '/Volumes/USB/A.sasproject', fstype: 'exfat' }))
      .toBe("This disk (exfat) can't hold a project you work on, so nothing was saved there. Save to a disk formatted for this computer (APFS on a Mac), and copy the project to this one afterwards.");
    expect(saveAsReplaceRefusalMessage('PROJECT_FILESYSTEM', undefined)).toMatch(/^This disk can't hold a project you work on/);
    expect(saveAsReplaceRefusalMessage('SAVE_AS_NOT_OPENED', { replaced: false, restored: true }))
      .toBe('The copy could not be opened, so the project that was there was put back as it was. Nothing was replaced; this project is still the open one.');
    expect(saveAsReplaceRefusalMessage('SAVE_AS_NOT_OPENED', { replaced: true, restored: false, leftover: '/m/.A.sasproject.tmp-41-3' }))
      .toBe('The copy is saved under that name but could not be opened, and this project is still the open one. The project it replaced is kept in the folder /m/.A.sasproject.tmp-41-3.');
  });

  it('every other refusal keeps its own words', () => {
    for (const code of ['SAVE_AS_EXISTS', 'READ_ONLY', 'SAVE_AS_FAILED', 'ENGINE_BUSY']) expect(saveAsReplaceRefusalMessage(code, {})).toBeNull();
    // A plain Save As that did not open (no replace was asked): the core's own words.
    expect(saveAsReplaceRefusalMessage('SAVE_AS_NOT_OPENED', { path: '/m/A.sasproject' })).toBeNull();
  });
});

describe('the notices after a replace', () => {
  it('a finished delete is routine; a failed one names the folder that is left', () => {
    expect(INFORMATIONAL_NOTICE_REASONS.replacedRemoved).toMatch(/deleted/);
    expect(noticeBanner({ kind: 'replacedRemoved', path: '/m/A.sasproject' })).toBeNull();
    expect(noticeBanner({ kind: 'replaceLeftover', path: '/m/A.sasproject', leftover: '/m/.A.sasproject.tmp-41-3', why: 'Permission denied' })).toEqual({
      severity: 'warning',
      title: "The replaced project wasn't fully deleted",
      message: 'Your project is saved and open. The project it replaced could not be fully deleted, and what is left is in the hidden folder /m/.A.sasproject.tmp-41-3. It is removed later on its own; nothing else is affected.',
      sticky: false,
    });
  });
});
