/** Web: the controls of one built-in effect, opened by its name in a panel's strip. */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MASTER_DRAWER_EVENT, onFxEditor, openFxEditor, showFxEditor, type FxEditorTarget } from '../services/browserFxEditor';
import { delayTime, FX_NOT_AVAILABLE, webFxSpec, type FxParam, type PanelFx } from '../services/browserPanelFx';
import { sliderStep } from '../services/slider-press';

const close = (): void => showFxEditor(null);

/** A frequency's slider gives each doubling the same room; its place is then the pitch, in hundredths of an octave. */
const spot = (p: FxParam, value: number): number => (p.scale === 'log' ? Math.round(Math.log2(value) * 100) / 100 : value);
const valueAt = (p: FxParam, at: number): number => (p.scale === 'log' ? Math.min(p.max, Math.max(p.min, Math.round(2 ** at))) : at);
const shown = (p: FxParam, value: number): string => {
  if (p.choices) return p.choices[Math.round(value)] ?? String(value);
  return p.unit ? `${value} ${p.unit}` : `${Math.round(value * 100)}%`;
};

const BOX = 'fixed bottom-24 left-3 right-3 sm:left-auto sm:right-4 sm:w-72 z-[9998] sas-modal-frame rounded-md border border-sas-border bg-sas-panel text-sas-text px-3.5 py-2.5 shadow-2xl text-xs outline-none overflow-y-auto';

/** While the master's drawer is open, the controls stand above it: its effects and its button stay in reach. Those of the master go with it. */
function usePlace(ofMaster: boolean): React.CSSProperties | undefined {
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    let seen: Element | null = null;
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => look());
    const look = (): void => {
      const drawer = document.querySelector('[data-testid="master-fx-drawer"]');
      if (ofMaster && seen && !drawer) { close(); return; }
      if (drawer !== seen) {
        sizes?.disconnect();
        if (drawer) sizes?.observe(drawer);
        seen = drawer;
      }
      setTop(drawer ? drawer.getBoundingClientRect().top : null);
    };
    look();
    const events = ['resize', MASTER_DRAWER_EVENT];
    for (const event of events) window.addEventListener(event, look);
    return () => { sizes?.disconnect(); for (const event of events) window.removeEventListener(event, look); };
  }, [ofMaster]);
  return top === null ? undefined : { bottom: window.innerHeight - top + 8, maxHeight: Math.max(120, top - 16) };
}

const Editor: React.FC<{ target: FxEditorTarget }> = ({ target }) => {
  const [fx, setFx] = useState<PanelFx | null>(target.read);
  const box = useRef<HTMLDivElement>(null);
  const place = usePlace(target.master === true);
  useEffect(() => {
    box.current?.focus();
    // Undo, Redo and an agent change the same values.
    const again = (): void => {
      const now = target.read();
      setFx(now);
      if (!now) close();
    };
    const events = ['edit:undo-changed', 'sas:project-switched', 'sas:master-fx-changed'];
    for (const event of events) window.addEventListener(event, again);
    return () => { for (const event of events) window.removeEventListener(event, again); };
  }, [target]);
  const spec = webFxSpec(fx?.pluginId);
  const onKeyDown = (e: React.KeyboardEvent): void => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  if (!fx) return null;
  if (!spec) {
    // An effect of a newer version: it has no knobs here, and the song keeps it.
    return (
      <div ref={box} role="dialog" aria-label={fx.pluginId} tabIndex={-1} data-testid="web-fx-editor" onKeyDown={onKeyDown} style={place} className={BOX}>
        <div className="flex items-center justify-between pb-1.5 mb-1 border-b border-sas-border/70">
          <span className="font-display tracking-wide text-sm text-sas-text">{fx.pluginId}</span>
          <button type="button" onClick={close} aria-label="Close" className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 px-2 py-1 flex items-center justify-center rounded border border-sas-border/60 text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors">✕</button>
        </div>
        <p className="mt-1 text-sas-muted" data-testid="web-fx-not-available">
          This effect is {FX_NOT_AVAILABLE}. It is not heard here. It stays {target.master ? 'on the master' : 'in the song'} with its settings.
        </p>
      </div>
    );
  }

  const change = async (key: string, value: number): Promise<void> => {
    setFx({ ...fx, params: { ...fx.params, [key]: value } });
    if (!(await target.set(key, value, sliderStep(`fx\u0000${key}`)))) setFx(target.read());
  };
  const renew = async (): Promise<void> => { if (await target.renew()) setFx(target.read()); };
  const time = delayTime(fx, target.bpm());
  const synced = time !== null && Boolean(fx.params.length);
  // The page's own knobs stand before those of the rack. A delay that keeps to a note length has no time to set.
  const knobs = [...spec.params.filter((p) => p.own), ...spec.params.filter((p) => !p.own && !(synced && p.key === 'timeMs'))];
  return (
    <div ref={box} role="dialog" aria-label={spec.name} tabIndex={-1} data-testid="web-fx-editor" onKeyDown={onKeyDown} style={place} className={BOX}>
      <div className="flex items-center justify-between pb-1.5 mb-1 border-b border-sas-border/70">
        <span className="font-display tracking-wide text-sm text-sas-text">{spec.name}</span>
        <button type="button" onClick={close} aria-label="Close" className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 px-2 py-1 flex items-center justify-center rounded border border-sas-border/60 text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors">✕</button>
      </div>
      {spec.newer && (
        <div className="mb-1 pb-1.5 border-b border-sas-border/70 text-sas-muted" data-testid="web-fx-newer">
          <p>{target.master ? 'This is the older one. The new one sounds different, and this one cannot be brought back.' : 'This song has the older one. The new one sounds different; Undo brings this one back.'}</p>
          <button type="button" onClick={() => void renew()} data-testid="web-fx-renew"
            className="mt-1 min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-border/60 text-sas-text hover:bg-sas-panel-alt transition-colors">Use the new one</button>
        </div>
      )}
      {knobs.map((p) => {
        const value = fx.params[p.key] ?? p.initial;
        if (p.own && p.choices) return (
          <label key={p.key} className="mt-1 flex items-center gap-2 min-h-[36px] sm:min-h-0">
            <span className="w-16 text-sas-muted">{p.label}</span>
            <select aria-label={p.label} value={value} onChange={(e) => void change(p.key, Number(e.target.value))}
              className="flex-1 min-h-[36px] sm:min-h-0 px-1 py-0.5 rounded-sm border border-sas-border bg-sas-panel-alt text-sas-text">
              {p.choices.map((name, number) => <option key={name} value={number}>{name}</option>)}
            </select>
            <span className="w-14 text-right tabular-nums" data-testid="web-fx-time">
              {synced && time ? `${Math.round(time.ms)} ms${time.whole ? '' : ' (longest)'}` : ''}
            </span>
          </label>
        );
        return (
          <label key={p.key} className="mt-1 flex items-center gap-2 min-h-[36px] sm:min-h-0">
            <span className="w-16 text-sas-muted">{p.label}</span>
            <input type="range" min={spot(p, p.min)} max={spot(p, p.max)} step={p.scale === 'log' ? 0.01 : p.step} value={spot(p, value)}
              aria-label={p.label} aria-valuetext={shown(p, value)}
              onChange={(e) => void change(p.key, valueAt(p, Number(e.target.value)))}
              onDoubleClick={() => void change(p.key, p.initial)} className="flex-1" />
            <span className="w-14 text-right tabular-nums">{shown(p, value)}</span>
          </label>
        );
      })}
    </div>
  );
};

export const WebFxEditor: React.FC = () => {
  const [target, setTarget] = useState(openFxEditor);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const again = (): void => { setTarget(openFxEditor()); setShown((n) => n + 1); };
    // Opened after the page was drawn and before it listens here: that is not told again.
    if (openFxEditor() !== target) again();
    return onFxEditor(again);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `target` is what the first drawing had
  }, []);
  return target ? <Editor key={shown} target={target} /> : null;
};
