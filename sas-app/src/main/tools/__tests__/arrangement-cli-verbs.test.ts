/**
 * S-135: `sas arrangement <verb>` names say what they act on. The old pairs
 * read as synonyms — `duplicate` (copy a section) vs `dup` (⌘D on a
 * selection), `remove` (delete a section) vs `clear` (silence bars) — so an
 * agent picked the wrong one. Every verb is unique, and the confusable bare
 * names are no longer a command's name — but they keep working as hidden,
 * deprecated aliases (cli.deprecatedCommands; the CLI prints "now …"), since
 * docs and scripts already use them. The TOOL names never changed.
 */
import { describe, it, expect } from '@jest/globals';

import { arrangementEditTools } from '../arrangement-edit-tools';
import { arrangementTools } from '../arrangement-tools';
import { arrangementExportTools } from '../arrangement-export-tools';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

const verbs = (tools: ToolDefinition[]): Map<string, string> => {
  const out = new Map<string, string>();
  for (const t of tools) {
    const cmd = typeof t.cli === 'object' && t.cli?.command ? t.cli.command : null;
    if (cmd?.startsWith('arrangement ')) out.set(t.name, cmd.slice('arrangement '.length));
  }
  return out;
};

describe('sas arrangement verbs (S-135)', () => {
  const all = verbs([...arrangementEditTools, ...arrangementTools, ...arrangementExportTools]);

  it('the four renamed verbs', () => {
    expect(all.get('arrangement_duplicate_instance')).toBe('duplicate-section');
    expect(all.get('arrangement_duplicate')).toBe('duplicate-selection');
    expect(all.get('arrangement_delete_instance')).toBe('remove-section');
    expect(all.get('arrangement_delete_region')).toBe('silence');
  });

  it('no two tools share a verb; the confusable bare names are gone', () => {
    const list = [...all.values()];
    expect(new Set(list).size).toBe(list.length);
    for (const bare of ['dup', 'duplicate', 'remove', 'clear']) expect(list).not.toContain(bare);
  });

  it('each old verb is its tool\'s deprecated alias (scripts keep working), and the tool names are unchanged', () => {
    const tools = new Map([...arrangementEditTools, ...arrangementTools, ...arrangementExportTools].map((t) => [t.name, t]));
    const deprecated = (name: string): string[] | undefined => {
      const cli = tools.get(name)?.cli;
      return typeof cli === 'object' ? cli?.deprecatedCommands : undefined;
    };
    expect(deprecated('arrangement_duplicate_instance')).toEqual(['arrangement duplicate']);
    expect(deprecated('arrangement_duplicate')).toEqual(['arrangement dup']);
    expect(deprecated('arrangement_delete_instance')).toEqual(['arrangement remove']);
    expect(deprecated('arrangement_delete_region')).toEqual(['arrangement clear']);
  });
});

