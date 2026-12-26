import { beforeEach, expect, test, vi } from 'vitest';

const native = vi.hoisted(() => ({
  invoke: vi.fn(async (..._: unknown[]) => undefined as unknown),
  exit: undefined as undefined | ((event: { payload: { instance_id: string; failed?: boolean; details?: string } }) => void),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, callback: never) => { if (name === 'minecraft_exited') native.exit = callback; return () => {}; }),
}));
vi.mock('../src/utils/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { cancelLaunch, startLaunch, stopGame, useCrash, useLaunch } from '../src/services/launchStore';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// Reads the store the way the button does, from a component mounted afterwards
async function stateOf(id: string) {
  const host = document.createElement('div'), root = createRoot(host);
  await act(async () => root.render(createElement(() => createElement('span', null, useLaunch(id).state))));
  const state = host.textContent;
  await act(async () => root.unmount());
  return state;
}
function deferred() {
  let resolve!: (started: boolean) => void, reject!: (error: unknown) => void;
  const promise = new Promise<boolean>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const exit = (id: string) => native.exit!({ payload: { instance_id: id } });

beforeEach(() => { localStorage.clear(); native.invoke.mockReset().mockResolvedValue(undefined); });

test('a second press while launching does not start another launch', async () => {
  const first = deferred(), run = vi.fn(() => first.promise);
  const done = startLaunch('double', run);
  await startLaunch('double', run);
  first.resolve(true);
  await done;
  expect(run).toHaveBeenCalledTimes(1);
  expect(await stateOf('double')).toBe('playing');
});

test('cancel aborts the launch, tells the native side once and returns to Play', async () => {
  const work = deferred();
  let signal!: AbortSignal, launchId!: number;
  const done = startLaunch('cancel', (s, id) => { signal = s; launchId = id; return work.promise; });
  await vi.waitFor(() => expect(signal).toBeDefined());
  cancelLaunch('cancel');
  cancelLaunch('cancel');
  expect(signal.aborted).toBe(true);
  expect(native.invoke.mock.calls).toEqual([['cancel_launch', { launchId }]]);
  work.resolve(false);
  await done;
  expect(await stateOf('cancel')).toBe('idle');
});

test('a cancel that arrives after the game started shows it running', async () => {
  const work = deferred(), run = vi.fn(() => work.promise);
  const done = startLaunch('late', run);
  await vi.waitFor(() => expect(run).toHaveBeenCalled());
  cancelLaunch('late');
  work.resolve(true);
  await done;
  expect(await stateOf('late')).toBe('playing');
});

test.each([
  ['an expired session', () => Promise.resolve(false)],
  ['a failed download', () => Promise.reject('boom')],
])('%s leaves the button on Play', async (_, run) => {
  await startLaunch('failed', run);
  expect(await stateOf('failed')).toBe('idle');
  expect(localStorage.getItem('last_played_failed')).toBeNull();
});

test('a game that closes before the launch returns is not shown as running', async () => {
  const work = deferred(), run = vi.fn(() => work.promise);
  const done = startLaunch('crash', run);
  await vi.waitFor(() => expect(run).toHaveBeenCalled());
  exit('crash');
  work.resolve(true);
  await done;
  expect(await stateOf('crash')).toBe('idle');
});

test('closing the game while the button is not on screen frees it and saves the time', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  await startLaunch('away', async () => true);
  now.mockReturnValue(1_000_000 + 5_400_000);
  exit('away');
  expect(await stateOf('away')).toBe('idle');
  expect(Number(localStorage.getItem('playtime_away'))).toBeCloseTo(1.5);
  now.mockRestore();
});

test('stop waits for the process to exit, and recovers if there is none', async () => {
  await startLaunch('stop', async () => true);
  await stopGame('stop');
  expect(native.invoke).toHaveBeenCalledWith('stop_minecraft_instance', { instanceId: 'stop' });
  expect(await stateOf('stop')).toBe('playing');
  native.invoke.mockRejectedValueOnce('No running Minecraft instance found');
  await stopGame('stop');
  expect(await stateOf('stop')).toBe('idle');
});

async function crashState() {
  const host = document.createElement('div'), root = createRoot(host);
  let dismiss!: () => void;
  await act(async () => root.render(createElement(() => { const [crash, close] = useCrash(); dismiss = close; return createElement('span', null, crash?.details ?? 'none'); })));
  const state = host.textContent;
  await act(async () => { dismiss(); });
  await act(async () => root.unmount());
  return state;
}
const fail = (id: string, details: string) => native.exit!({ payload: { instance_id: id, failed: true, details } });

test('a game that dies reports the crash, even before the launch command returns', async () => {
  await startLaunch('crash', async () => true);
  fail('crash', 'boom');
  expect(await stateOf('crash')).toBe('idle');
  expect(await crashState()).toBe('boom');
  expect(await crashState()).toBe('none');

  const work = deferred();
  const done = startLaunch('early', () => work.promise);
  await vi.waitFor(() => expect(native.exit).toBeDefined());
  fail('early', 'at once');
  work.resolve(true);
  await done;
  expect(await crashState()).toBe('at once');
});

test('a game the player stops is not a crash', async () => {
  await startLaunch('stopped', async () => true);
  await stopGame('stopped');
  fail('stopped', 'killed');
  expect(await crashState()).toBe('none');
  expect(await stateOf('stopped')).toBe('idle');
});
