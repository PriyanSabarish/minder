/**
 * Browser Web Push & iOS PWA adapter (isolated outside frontend/src/core/).
 * Handles Service Worker registration, VAPID subscription, iOS standalone detection,
 * App Badging API, and pending-nudge cold-launch recovery.
 */

import { resolveApiBaseUrl } from '../core/apiClient';

export interface PushConfigResponse {
  public_key: string | null;
  enabled: boolean;
  demo_chase_enabled: boolean;
  subscription_count: number;
}

export interface PendingNudgeResponse {
  task_id: string | null;
  created_at: string | null;
}

export interface ChaseModeResponse {
  ok: boolean;
  demo_chase_enabled: boolean;
}

export interface TestPushResponse {
  ok: boolean;
  scheduled: boolean;
  task_id: string | null;
  delay_seconds: number;
  subscription_count: number;
  detail: string | null;
}

export interface SubscribePushResult {
  ok: boolean;
  permission: NotificationPermission | 'unsupported';
  subscription: PushSubscription | null;
  error?: string;
}

function resolveBase(apiBase?: string): string {
  return resolveApiBaseUrl(apiBase);
}

async function parseErrorDetail(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { detail?: string; error?: { message?: string } };
    if (typeof data?.detail === 'string' && data.detail.trim()) {
      return data.detail.trim();
    }
    if (typeof data?.error?.message === 'string' && data.error.message.trim()) {
      return data.error.message.trim();
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return fallback;
}

export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const classicIOS = /iPad|iPhone|iPod/i.test(ua);
  const iPadOSDesktopMode =
    navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
  return classicIOS || iPadOSDesktopMode;
}

export function isStandalonePWA(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const mqStandalone =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const navStandalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return Boolean(mqStandalone || navStandalone);
}

export function isPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', {
      scope: '/',
    });
    return registration;
  } catch {
    return null;
  }
}

export async function getPushConfig(apiBase?: string): Promise<PushConfigResponse> {
  const res = await fetch(`${resolveBase(apiBase)}/push/vapid-public-key`, {
    method: 'GET',
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, 'Could not load push configuration.'));
  }
  return (await res.json()) as PushConfigResponse;
}

export async function getCurrentSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) {
    return null;
  }
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/')) ??
      (await navigator.serviceWorker.getRegistration());
    if (!reg) {
      return null;
    }
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

/**
 * Subscribe this device to Web Push.
 * MUST be called directly from a user gesture (click/tap) on iOS Safari.
 * When `preloadedPublicKey` is supplied (prefetched on Settings mount), it goes
 * straight from `Notification.requestPermission()` -> `pushManager.subscribe()`
 * without an intermediate network wait that can expire iOS gesture activation.
 */
export async function subscribePush(
  apiBase?: string,
  preloadedPublicKey?: string | null,
): Promise<SubscribePushResult> {
  if (!isPushSupported()) {
    return {
      ok: false,
      permission: 'unsupported',
      subscription: null,
      error: 'Web Push is not supported in this browser.',
    };
  }

  // Invoke Notification.requestPermission() FIRST inside the user gesture handler.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return {
      ok: false,
      permission,
      subscription: null,
      error:
        permission === 'denied'
          ? 'Notifications are blocked. Allow them in browser or iOS Settings.'
          : 'Notification permission was dismissed.',
    };
  }

  const reg = (await registerServiceWorker()) ?? (await navigator.serviceWorker.ready);
  if (!reg) {
    return {
      ok: false,
      permission,
      subscription: null,
      error: 'Service Worker could not be registered.',
    };
  }

  const readyReg = await navigator.serviceWorker.ready;
  let publicKey = preloadedPublicKey?.trim() || '';
  if (!publicKey) {
    const config = await getPushConfig(apiBase);
    if (!config.enabled || !config.public_key) {
      return {
        ok: false,
        permission,
        subscription: null,
        error: 'Server VAPID keys are not configured yet.',
      };
    }
    publicKey = config.public_key;
  }

  let subscription = await readyReg.pushManager.getSubscription();
  if (!subscription) {
    subscription = await readyReg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  const json = subscription.toJSON();
  const endpoint = json.endpoint || subscription.endpoint;
  const p256dh = json.keys?.p256dh || '';
  const auth = json.keys?.auth || '';
  if (!endpoint || !p256dh || !auth) {
    return {
      ok: false,
      permission,
      subscription: null,
      error: 'Browser returned an incomplete push subscription.',
    };
  }

  const res = await fetch(`${resolveBase(apiBase)}/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      endpoint,
      keys: { p256dh, auth },
      user_agent: navigator.userAgent || '',
    }),
  });
  if (!res.ok) {
    return {
      ok: false,
      permission,
      subscription: null,
      error: await parseErrorDetail(res, 'Failed to save push subscription on server.'),
    };
  }

  return { ok: true, permission, subscription };
}

export async function unsubscribePush(apiBase?: string): Promise<boolean> {
  const existing = await getCurrentSubscription();
  if (!existing) {
    return true;
  }
  const endpoint = existing.endpoint;
  try {
    await existing.unsubscribe();
  } catch {
    // Continue removing server record even if browser already dropped it.
  }

  const res = await fetch(`${resolveBase(apiBase)}/push/subscribe`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, 'Failed to remove push subscription.'));
  }
  return true;
}

export async function sendTestPush(
  apiBase?: string,
  taskId?: string | null,
  delaySeconds = 5,
): Promise<TestPushResponse> {
  const res = await fetch(`${resolveBase(apiBase)}/push/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      task_id: taskId ?? null,
      delay_seconds: delaySeconds,
    }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, 'Could not schedule test nudge.'));
  }
  return (await res.json()) as TestPushResponse;
}

export async function setDemoChaseMode(
  apiBase: string | undefined,
  enabled: boolean,
): Promise<ChaseModeResponse> {
  const res = await fetch(`${resolveBase(apiBase)}/push/chase-mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) {
    throw new Error(await parseErrorDetail(res, 'Could not update Demo Chase mode.'));
  }
  return (await res.json()) as ChaseModeResponse;
}

export async function fetchPendingNudge(
  apiBase?: string,
): Promise<PendingNudgeResponse> {
  const res = await fetch(`${resolveBase(apiBase)}/push/pending-nudge`, {
    method: 'GET',
  });
  if (!res.ok) {
    return { task_id: null, created_at: null };
  }
  return (await res.json()) as PendingNudgeResponse;
}

export async function ackPendingNudge(apiBase?: string): Promise<void> {
  try {
    await fetch(`${resolveBase(apiBase)}/push/pending-nudge/ack`, {
      method: 'POST',
    });
  } catch {
    // Non-fatal: cold-launch recovery already consumed locally.
  }
}

export async function clearAppBadge(): Promise<void> {
  if (typeof navigator === 'undefined') {
    return;
  }
  try {
    const nav = navigator as Navigator & {
      clearAppBadge?: () => Promise<void>;
    };
    if (typeof nav.clearAppBadge === 'function') {
      await nav.clearAppBadge();
    }
  } catch {
    // App Badging API is optional.
  }
}
