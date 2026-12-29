/**
 * Shared live device clock adapter (isolated outside frontend/src/core/).
 * Ticks every 15 seconds AND refreshes immediately on visibilitychange (visible)
 * and window focus (essential for iOS PWAs waking from Lock Screen / background).
 */

import { useSyncExternalStore } from 'react';

import { formatUtcMsAsLocalIso } from '../core/timeMapping';

export interface LiveClockSnapshot {
  nowMs: number;
  /** East-of-UTC offset in minutes (ISO-8601 sign: +660 for +11:00, -300 for -05:00). */
  tzOffsetMinutes: number;
  nowIso: string;
}

const TICK_INTERVAL_MS = 15_000;

export function getLocalTzOffsetMinutes(date: Date = new Date()): number {
  const offset = -date.getTimezoneOffset();
  return offset === 0 ? 0 : offset;
}

export function getNowLocalIso(date: Date = new Date()): string {
  return formatUtcMsAsLocalIso(date.getTime(), getLocalTzOffsetMinutes(date));
}

function createSnapshot(): LiveClockSnapshot {
  const now = new Date();
  const nowMs = now.getTime();
  const tzOffsetMinutes = getLocalTzOffsetMinutes(now);
  return {
    nowMs,
    tzOffsetMinutes,
    nowIso: formatUtcMsAsLocalIso(nowMs, tzOffsetMinutes),
  };
}

let currentSnapshot: LiveClockSnapshot = createSnapshot();
const listeners = new Set<() => void>();
let intervalId: number | null = null;
let domBound = false;

function emitTick(): void {
  currentSnapshot = createSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function handleVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    emitTick();
  }
}

function handleWindowFocus(): void {
  emitTick();
}

function ensureClockRunning(): void {
  if (typeof window === 'undefined') {
    return;
  }
  if (intervalId === null) {
    intervalId = window.setInterval(emitTick, TICK_INTERVAL_MS);
  }
  if (!domBound) {
    domBound = true;
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
  }
}

function maybeStopClock(): void {
  if (listeners.size > 0 || typeof window === 'undefined') {
    return;
  }
  if (intervalId !== null) {
    window.clearInterval(intervalId);
    intervalId = null;
  }
  if (domBound) {
    domBound = false;
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('focus', handleWindowFocus);
  }
}

function subscribeClock(listener: () => void): () => void {
  listeners.add(listener);
  ensureClockRunning();
  return () => {
    listeners.delete(listener);
    maybeStopClock();
  };
}

function getClockSnapshot(): LiveClockSnapshot {
  return currentSnapshot;
}

/**
 * Subscribe to the live device clock (`nowMs`, `tzOffsetMinutes`, `nowIso`).
 * Shares a single 15s timer + wake listeners across the entire app.
 */
export function useLiveClock(): LiveClockSnapshot {
  return useSyncExternalStore(subscribeClock, getClockSnapshot, getClockSnapshot);
}
