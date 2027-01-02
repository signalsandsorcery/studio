/** @jest-environment jsdom */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { WebFxEditor } from '../WebFxEditor';
import { MASTER_DRAWER_EVENT, openFxEditor, showFxEditor, type FxEditorTarget } from '../../services/browserFxEditor';

const target = (master?: true): FxEditorTarget => ({
  read: () => ({ pluginId: 'web-limiter-2', enabled: true, params: {} }), set: async () => true, renew: async () => true, bpm: () => 120, master,
});
const drawer = (top: number): HTMLElement => {
  const one = document.createElement('div');
  one.dataset.testid = 'master-fx-drawer';
  one.getBoundingClientRect = () => ({ top }) as DOMRect;
  document.body.append(one);
  return one;
};
const told = (): void => act(() => { window.dispatchEvent(new Event(MASTER_DRAWER_EVENT)); });
const style = (): CSSStyleDeclaration => screen.getByTestId('web-fx-editor').style;

afterEach(() => { act(() => showFxEditor(null)); document.querySelector('[data-testid="master-fx-drawer"]')?.remove(); });

test('the controls of a master effect stand above the drawer, no higher than the screen, and close with it', () => {
  const open = drawer(500);
  render(<WebFxEditor />);
  act(() => showFxEditor(target(true)));
  expect([style().bottom, style().maxHeight]).toEqual([`${window.innerHeight - 492}px`, '484px']);
  open.remove();
  told();
  expect(screen.queryByTestId('web-fx-editor')).toBeNull();
  expect(openFxEditor()).toBeNull();
});

test('the controls of a panel\'s effect make room for the drawer, and stay when it closes', () => {
  render(<WebFxEditor />);
  act(() => showFxEditor(target()));
  expect(style().bottom).toBe('');
  const open = drawer(400);
  told();
  expect(style().bottom).toBe(`${window.innerHeight - 392}px`);
  open.remove();
  told();
  expect(style().bottom).toBe('');
});
