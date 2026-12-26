import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { logger } from '@/utils/logger';

/**
 * Launch state lives here, not in the button: the button unmounts when the user
 * opens Settings or Skins, while the download or the game carries on.
 */
export type Launch = { state: 'idle' | 'launching' | 'playing'; startTime: number; cancelling: boolean };

/** Resolves true once the game process is running. */
export type LaunchRun = (signal: AbortSignal, launchId: number) => Promise<boolean>;

const IDLE: Launch = { state: 'idle', startTime: 0, cancelling: false };
const launches = new Map<string, Launch>();
const pending = new Map<string, { controller: AbortController; launchId: number; exited: boolean }>();
const listeners = new Set<() => void>();
let exitListener: Promise<unknown> | undefined;
let lastLaunchId = 0;

const get = (instanceId: string) => launches.get(instanceId) ?? IDLE;

function publish(instanceId: string, launch: Launch) {
  launches.set(instanceId, launch);
  listeners.forEach((listener) => listener());
}

function recordPlayTime(instanceId: string, startTime: number) {
  const key = `playtime_${instanceId}`;
  const previous = parseFloat(localStorage.getItem(key) ?? '') || 0;
  localStorage.setItem(key, String(previous + (Date.now() - startTime) / 3_600_000));
  window.dispatchEvent(new CustomEvent('playtime_updated', { detail: { instanceId } }));
}

function gameEnded(instanceId: string) {
  const launch = get(instanceId);
  if (launch.state === 'playing') {
    recordPlayTime(instanceId, launch.startTime);
    publish(instanceId, IDLE);
  }
  // A game that dies before the launch command returns must not end up shown as running.
  const running = pending.get(instanceId);
  if (running) running.exited = true;
}

function watchExits() {
  exitListener ??= listen<{ instance_id: string }>('minecraft_exited', (event) => gameEnded(event.payload.instance_id))
    .catch((error) => {
      exitListener = undefined;
      void logger.error('Could not watch for the game closing', error, 'launchStore');
    });
  return exitListener;
}

export async function startLaunch(instanceId: string, run: LaunchRun) {
  if (get(instanceId).state !== 'idle') return;
  lastLaunchId = Math.max(Date.now(), lastLaunchId + 1);
  const attempt = { controller: new AbortController(), launchId: lastLaunchId, exited: false };
  pending.set(instanceId, attempt);
  publish(instanceId, { state: 'launching', startTime: Date.now(), cancelling: false });

  let started = false;
  try {
    await watchExits();
    started = !attempt.controller.signal.aborted && await run(attempt.controller.signal, attempt.launchId);
  } catch (error) {
    void logger.error(`Error during launch for instance ${instanceId}`, error, 'launchStore');
  }
  pending.delete(instanceId);

  if (!started || attempt.exited) {
    publish(instanceId, IDLE);
    return;
  }
  const startTime = Date.now();
  publish(instanceId, { state: 'playing', startTime, cancelling: false });
  localStorage.setItem(`last_played_${instanceId}`, String(startTime));
  window.dispatchEvent(new CustomEvent('last_played_updated', { detail: { instanceId } }));
}

export function cancelLaunch(instanceId: string) {
  const attempt = pending.get(instanceId);
  if (!attempt || attempt.controller.signal.aborted) return;
  attempt.controller.abort();
  publish(instanceId, { ...get(instanceId), cancelling: true });
  void invoke('cancel_launch', { launchId: attempt.launchId })
    .catch((error) => logger.error('Error cancelling the launch', error, 'launchStore'));
}

export async function stopGame(instanceId: string) {
  if (get(instanceId).state !== 'playing') return;
  try {
    // The exit event moves the button back once the process is really gone.
    await invoke('stop_minecraft_instance', { instanceId });
  } catch (error) {
    void logger.error('Error stopping Minecraft', error, 'launchStore');
    gameEnded(instanceId);
  }
}

export function useLaunch(instanceId: string): Launch {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => get(instanceId),
  );
}
