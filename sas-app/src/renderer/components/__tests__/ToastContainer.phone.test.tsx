/** On a phone notices come one at a time, on a wide page all of them stand below each other as before. */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { ToastProvider, useToast } from '../../contexts/ToastContext';
import type { ToastOptions } from '../../types/toast';
import { ToastContainer } from '../ToastContainer';

let show: (options: ToastOptions) => string;
const Grab: React.FC = () => { show = useToast().showToast; return null; };
const titles = (): string[] => screen.queryAllByRole('heading').map((one) => one.textContent ?? '');
const wait = (ms: number): void => act(() => { jest.advanceTimersByTime(ms); });
const say = (...all: ToastOptions[]): void => act(() => all.forEach((one) => { show(one); }));

function open(phone: boolean): void {
  window.matchMedia = ((query: string) => ({ matches: phone && query.includes('max-width: 639px'), addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  render(<ToastProvider><Grab /><ToastContainer /></ToastProvider>);
}
const three: ToastOptions[] = ['Using Defaults', 'Bars Updated', 'Tempo Updated'].map((title) => ({ type: 'info', title }));

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

it('shows all of them on a wide page', () => {
  open(false);
  say(...three);
  expect(titles()).toEqual(['Using Defaults', 'Bars Updated', 'Tempo Updated']);
});

it('shows one after the other on a phone, and loses none', () => {
  open(true);
  say(...three);
  expect(titles()).toEqual(['Using Defaults']);
  wait(2500);
  expect(titles()).toEqual(['Bars Updated']);
  wait(2500);
  expect(titles()).toEqual(['Tempo Updated']);
  wait(4000);
  expect(titles()).toEqual(['Tempo Updated']);
  wait(1000);
  expect(titles()).toEqual([]);
});

it('shows a failure before the rest, for as long as it takes to read', () => {
  open(true);
  say(three[0]!, { type: 'error', title: 'Not Saved' }, three[1]!);
  expect(titles()).toEqual(['Not Saved']);
  wait(4900);
  expect(titles()).toEqual(['Not Saved']);
  wait(100);
  expect(titles()).toEqual(['Using Defaults']);
});

it('does not let a notice that stays hold back the others', () => {
  open(true);
  say({ type: 'error', title: 'Restart the engine', duration: 0 }, three[0]!);
  expect(titles()).toEqual(['Using Defaults']);
  wait(2500);
  expect(titles()).toEqual(['Restart the engine']);
  wait(60000);
  expect(titles()).toEqual(['Restart the engine']);
});
