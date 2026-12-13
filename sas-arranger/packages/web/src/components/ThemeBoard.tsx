/**
 * Theme board — the remix view's answer to "reorder the themes easily" and
 * "flag themes on importance" (Steve, 2026-09-04). One row per scene of the
 * latest push, sharing the A/B/C letters the section pills use: drag (or
 * ▲▼ on a phone) to set the first-appearance ORDER, tap a tier (lead /
 * support / accent), pin a theme to open or close the piece, add a short
 * note. Save sends the whole brief; it applies to the NEXT draft, remix or
 * edit — existing mixes are immutable, so the board never touches the one
 * playing.
 *
 * State math lives in lib/themeBrief.ts (tested); this file is layout.
 */
import { useEffect, useMemo, useState } from 'react';
import type {
  ProjectScene,
  ThemeBrief,
  ThemeBriefEntry,
  ThemePlacement,
  ThemePriority,
} from '@signalsandsorcery/arranger-contract';

import {
  PRIORITIES,
  PRIORITY_HELP,
  THEME_NOTE_MAX_CHARS,
  briefSummary,
  moveRow,
  rowsFromBrief,
  sameBrief,
  setNote,
  setPriority,
  togglePlacement,
  toRequest,
  type ThemeRow,
} from '../lib/themeBrief';

const OPEN_KEY = 'sas.arranger.themeBoardOpen';

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeOpen(open: boolean): void {
  try {
    window.localStorage.setItem(OPEN_KEY, open ? '1' : '0');
  } catch {
    /* private mode — the toggle just doesn't persist */
  }
}

interface Props {
  scenes: ProjectScene[];
  brief: ThemeBrief | null;
  onSave: (body: { themes: ThemeBriefEntry[] }) => Promise<unknown>;
  saving: boolean;
  error: Error | null;
}

export function ThemeBoard({ scenes, brief, onSave, saving, error }: Props): JSX.Element | null {
  const saved = useMemo(() => rowsFromBrief(scenes, brief), [scenes, brief]);
  const [rows, setRows] = useState<ThemeRow[]>(saved);
  const [open, setOpen] = useState<boolean>(readOpen);
  const [dragging, setDragging] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  // The server's copy is the truth: after a save (or another device's save)
  // the rows re-seed from it. Local edits in flight are kept only while the
  // saved brief has not moved underneath them.
  const savedKey = `${brief?.updated_at ?? ''}|${scenes.map((s) => s.scene_id).join(',')}`;
  useEffect(() => {
    setRows(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);

  if (scenes.length === 0) return null;

  const dirty = !sameBrief(rows, saved, scenes);
  const summary = briefSummary(saved, scenes);

  const toggleOpen = (): void => {
    setOpen((v) => {
      writeOpen(!v);
      return !v;
    });
  };

  const save = async (): Promise<void> => {
    setSavedNotice(false);
    try {
      await onSave(toRequest(rows, scenes));
      setSavedNotice(true);
    } catch {
      /* the hook exposes the error; nothing else to do here */
    }
  };

  const indexOf = (sceneId: string): number => rows.findIndex((r) => r.scene.scene_id === sceneId);

  const dropOn = (targetId: string): void => {
    if (!dragging || dragging === targetId) return;
    setRows((current) => moveRow(current, indexOf(dragging), indexOf(targetId)));
    setDragging(null);
  };

  return (
    <section className={`theme-board ${open ? 'open' : ''}`} aria-label="Theme brief">
      <button type="button" className="theme-board-header" onClick={toggleOpen} aria-expanded={open}>
        <span className="theme-board-chevron" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="theme-board-title">Themes</span>
        <span className="theme-board-summary">
          {summary ?? 'all equal — set an order and a lead theme'}
          {dirty ? ' · unsaved' : ''}
        </span>
      </button>

      {open && (
        <div className="theme-board-body">
          <p className="theme-board-help">
            Drag to set the order the themes first appear. Tag the theme the piece is about as{' '}
            <b>lead</b>; keep contrast material as <b>accent</b>. Applies to the next draft or
            remix.
          </p>
          <ol className="theme-rows">
            {rows.map((row, i) => {
              const id = row.scene.scene_id;
              const meta = [row.scene.key, row.scene.bars ? `${row.scene.bars} bars` : null]
                .filter(Boolean)
                .join(' · ');
              return (
                <li
                  key={id}
                  className={[
                    'theme-row',
                    row.priority,
                    dragging === id ? 'dragging' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    setDragging(id);
                  }}
                  onDragEnd={() => setDragging(null)}
                  onDragOver={(e) => {
                    if (dragging) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    dropOn(id);
                  }}
                >
                  <span className="theme-grip" title="Drag to reorder" aria-hidden="true">
                    ⋮⋮
                  </span>
                  <span className="theme-order">
                    <button
                      type="button"
                      className="theme-arrow"
                      disabled={i === 0}
                      title="Earlier"
                      aria-label={`Move ${row.scene.letter} earlier`}
                      onClick={() => setRows((c) => moveRow(c, i, i - 1))}
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      className="theme-arrow"
                      disabled={i === rows.length - 1}
                      title="Later"
                      aria-label={`Move ${row.scene.letter} later`}
                      onClick={() => setRows((c) => moveRow(c, i, i + 1))}
                    >
                      ▼
                    </button>
                  </span>
                  <span className="theme-letter" title={`Sections ${row.scene.letter}1, ${row.scene.letter}2 …`}>
                    {row.scene.letter}
                  </span>
                  <span className="theme-name">
                    <span className="theme-name-text">{row.scene.name || row.scene.scene_id}</span>
                    {meta ? <span className="theme-meta">{meta}</span> : null}
                  </span>
                  <span className="theme-tiers" role="radiogroup" aria-label={`Priority of ${row.scene.letter}`}>
                    {PRIORITIES.map((tier: ThemePriority) => (
                      <button
                        key={tier}
                        type="button"
                        role="radio"
                        aria-checked={row.priority === tier}
                        className={`theme-tier ${tier} ${row.priority === tier ? 'on' : ''}`}
                        title={PRIORITY_HELP[tier]}
                        onClick={() => setRows((c) => setPriority(c, id, tier))}
                      >
                        {tier}
                      </button>
                    ))}
                  </span>
                  <span className="theme-pins">
                    {(['open', 'close'] as ThemePlacement[]).map((pin) => (
                      <button
                        key={pin}
                        type="button"
                        aria-pressed={row.placement === pin}
                        className={`theme-pin ${row.placement === pin ? 'on' : ''}`}
                        title={pin === 'open' ? 'This theme opens the piece' : 'This theme closes the piece'}
                        onClick={() => setRows((c) => togglePlacement(c, id, pin))}
                      >
                        {pin === 'open' ? '⇤ opens' : 'closes ⇥'}
                      </button>
                    ))}
                  </span>
                  <input
                    type="text"
                    className="theme-note"
                    value={row.note}
                    maxLength={THEME_NOTE_MAX_CHARS}
                    placeholder="note — e.g. “only near the end”"
                    aria-label={`Note for ${row.scene.letter}`}
                    onChange={(e) => setRows((c) => setNote(c, id, e.target.value))}
                  />
                </li>
              );
            })}
          </ol>
          <div className="theme-board-actions">
            <button
              type="button"
              className="primary"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? 'Saving…' : 'Save brief'}
            </button>
            <button type="button" disabled={!dirty || saving} onClick={() => setRows(saved)}>
              Reset
            </button>
            {error ? (
              <span className="status error">Could not save the brief: {error.message}</span>
            ) : savedNotice && !dirty ? (
              <span className="status notice">Saved — the next draft or remix follows it.</span>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
