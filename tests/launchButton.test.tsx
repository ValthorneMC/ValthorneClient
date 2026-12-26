import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const store = vi.hoisted(() => ({
  launch: { state: 'idle', startTime: 0, cancelling: false },
  startLaunch: vi.fn(), cancelLaunch: vi.fn(), stopGame: vi.fn(),
}));
vi.mock('../src/services/launchStore', () => ({ ...store, useLaunch: () => store.launch }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import LaunchButton, { HOLD_MS } from '../src/components/LaunchButton';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
const button = () => host.querySelector('button')!;
const render = async (state: 'idle' | 'launching' | 'playing') => {
  store.launch = { state, startTime: Date.now(), cancelling: false };
  await act(async () => root.render(<LaunchButton onLaunch={async () => true} />));
};
const fire = (event: Event) => act(async () => { button().dispatchEvent(event); });
const pointer = (type: string) => fire(new MouseEvent(type, { bubbles: true, button: 0 }));
const key = (type: string, repeat = false) => fire(new KeyboardEvent(type, { bubbles: true, key: 'Enter', repeat, cancelable: true }));
const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

test('a short click does not close the game; holding does, once', async () => {
  await render('playing');
  await pointer('pointerdown'); await wait(HOLD_MS - 50); await pointer('pointerup'); await wait(HOLD_MS);
  await act(async () => button().click());
  expect(store.stopGame).not.toHaveBeenCalled();
  await pointer('pointerdown'); await wait(HOLD_MS * 3);
  expect(store.stopGame).toHaveBeenCalledTimes(1);
});

test('dragging off the button or switching window abandons the hold', async () => {
  await render('playing');
  await pointer('pointerdown'); await pointer('pointerout'); await wait(HOLD_MS);
  await pointer('pointerdown'); await act(async () => { window.dispatchEvent(new Event('blur')); }); await wait(HOLD_MS);
  expect(store.stopGame).not.toHaveBeenCalled();
});

test('the keyboard can hold to stop, and key repeat does not restart the timer', async () => {
  await render('playing');
  await key('keydown'); await wait(HOLD_MS / 2); await key('keydown', true); await wait(HOLD_MS / 2);
  expect(store.stopGame).toHaveBeenCalledTimes(1);
});

test('the second click of a double click does not cancel the launch', async () => {
  await render('launching');
  await fire(new MouseEvent('click', { bubbles: true, detail: 2 }));
  expect(store.cancelLaunch).not.toHaveBeenCalled();
  await fire(new MouseEvent('click', { bubbles: true, detail: 1 }));
  expect(store.cancelLaunch).toHaveBeenCalledTimes(1);
});

test('leaving the view mid-hold does not close the game later', async () => {
  await render('playing');
  await pointer('pointerdown');
  await act(async () => root.render(<></>));
  await wait(HOLD_MS * 2);
  expect(store.stopGame).not.toHaveBeenCalled();
});

test('letting go after the game has closed does not start it again', async () => {
  await render('playing');
  await pointer('pointerdown'); await wait(HOLD_MS);
  await render('idle');
  await fire(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await key('keydown', true);
  expect(store.startLaunch).not.toHaveBeenCalled();
  await pointer('pointerdown');
  await fire(new MouseEvent('click', { bubbles: true, detail: 1 }));
  expect(store.startLaunch).toHaveBeenCalledTimes(1);
});

test('a double click on cancel does not launch again', async () => {
  await render('idle');
  await fire(new MouseEvent('click', { bubbles: true, detail: 2 }));
  expect(store.startLaunch).not.toHaveBeenCalled();
});
