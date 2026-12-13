/**
 * The agent's visible cursor (S-390, design C): a pointer that glides to each narrated step, a highlight around the
 * element it acts on, and the step's narration beside it. Pointer-events none — it never takes a click from the
 * person. Renders nothing while hidden. Also the mount point that connects the command layer to main's gateway.
 */
import React, { useEffect, useState } from 'react';
import { agentCursor, type CursorState, type CursorStore } from './cursor';
import { installCommandLayer } from './index';

export const AgentCursorOverlay: React.FC<{ store?: CursorStore }> = ({ store = agentCursor() }) => {
  const [state, setState] = useState<CursorState>(store.get());
  useEffect(() => store.subscribe(setState), [store]);
  if (!state.visible) return null;
  const glide = `${state.glideMs}ms`;
  return (
    <div data-testid="agent-cursor-overlay" aria-hidden="true" style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 9999 }}>
      {state.highlight && (
        <div
          data-testid="agent-cursor-highlight"
          style={{
            position: 'fixed',
            left: state.highlight.x - 3,
            top: state.highlight.y - 3,
            width: state.highlight.width + 6,
            height: state.highlight.height + 6,
            border: '2px solid #6AF2C5',
            borderRadius: 4,
            boxShadow: '0 0 12px rgba(106, 242, 197, 0.45)',
            transition: `all ${glide} ease-out`,
          }}
        />
      )}
      <div
        data-testid="agent-cursor"
        data-parked={state.parked ? 'true' : 'false'}
        style={{ position: 'fixed', left: state.x, top: state.y, transition: `left ${glide} ease-out, top ${glide} ease-out` }}
      >
        <svg width="18" height="22" viewBox="0 0 18 22" style={{ display: 'block' }}>
          <path d="M1 1 L1 18 L6 13.5 L9.5 21 L12.5 19.6 L9 12.5 L16 12.5 Z" fill="#6AF2C5" stroke="#0b0f14" strokeWidth="1.2" />
        </svg>
        {(state.label || state.actor) && (
          <div
            data-testid="agent-cursor-label"
            style={{
              marginLeft: 16,
              marginTop: -6,
              padding: '2px 6px',
              fontSize: 11,
              whiteSpace: 'nowrap',
              background: 'rgba(11, 15, 20, 0.9)',
              color: '#6AF2C5',
              border: '1px solid rgba(106, 242, 197, 0.5)',
              borderRadius: 3,
            }}
          >
            {state.label}
            {state.actor ? ` · ${state.actor}` : ''}
          </div>
        )}
      </div>
    </div>
  );
};

/** Mounted once inside the app: connects the command layer to main and renders the agent cursor. */
export const CommandLayer: React.FC = () => {
  useEffect(() => installCommandLayer(), []);
  return <AgentCursorOverlay />;
};
