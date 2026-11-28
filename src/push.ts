import { deleteToken, getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import { app, db, firebaseConfig, useEmulators, vapidKey } from './firebase';

export type PushStatus = 'checking' | 'unsupported' | 'needs-install' | 'blocked' | 'on' | 'off' | 'push-failed';

/** What went wrong while turning notifications on, shown in Settings so a screenshot is enough to diagnose. */
export interface PushFailure { step: string; error: string; env: string }
export let lastPushFailure: PushFailure | null = null;

function browserName(): string {
  const ua = navigator.userAgent;
  const m = /(Firefox|FxiOS|SamsungBrowser|EdgA?|OPR|CriOS|Chrome|Version)\/([\d.]+)/.exec(ua);
  const name = m ? (m[1] === 'Version' ? 'Safari' : m[1]) : 'Unknown';
  return `${name} ${m ? m[2].split('.')[0] : ''}`.trim();
}

export function pushEnvironment(reg?: ServiceWorkerRegistration | null): string {
  const sw = reg?.active ? reg.active.state : 'serviceWorker' in navigator ? 'no active worker' : 'no SW support';
  return [
    browserName(),
    isStandalone ? 'installed' : 'in browser tab',
    `permission ${'Notification' in window ? Notification.permission : 'n/a'}`,
    'PushManager' in window ? 'PushManager yes' : 'PushManager no',
    `SW ${sw}`
  ].join(' · ');
}

const errText = (e: unknown) => {
  const err = e as { name?: string; code?: string; message?: string };
  return [err?.code || err?.name, err?.message].filter(Boolean).join(': ').slice(0, 220) || String(e);
};

function urlBase64ToBytes(b64: string): Uint8Array {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const TOKEN_KEY = 'payback.pushToken';

export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

const store = {
  get: (): string | null => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } },
  set: (v: string | null) => { try { v ? localStorage.setItem(TOKEN_KEY, v) : localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ } }
};

export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  const params = new URLSearchParams({
    apiKey: firebaseConfig.apiKey || '', projectId: firebaseConfig.projectId || '',
    messagingSenderId: firebaseConfig.messagingSenderId || '', appId: firebaseConfig.appId || '',
    push: useEmulators ? '0' : '1'
  });
  return navigator.serviceWorker.register(`/sw.js?${params}`, { scope: '/' }).catch(() => null);
}

async function supported(): Promise<boolean> {
  return !useEmulators && !!vapidKey && 'Notification' in window && (await isSupported().catch(() => false));
}

export async function pushStatus(): Promise<PushStatus> {
  if (isIOS && !isStandalone) return 'needs-install';
  if (!(await supported())) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return Notification.permission === 'granted' && store.get() ? 'on' : 'off';
}

export async function enablePush(uid: string): Promise<PushStatus> {
  lastPushFailure = null;
  if (!(await supported())) return 'unsupported';
  let step = 'permission';
  let reg: ServiceWorkerRegistration | null = null;
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return perm === 'denied' ? 'blocked' : 'off';

    step = 'service worker';
    reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('service worker not ready after 10s')), 10_000))
    ]);

    // Ask the browser's own push service first, so a missing one shows up clearly.
    step = 'browser push subscribe';
    const existing = await reg.pushManager.getSubscription();
    if (!existing) {
      await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(vapidKey) as BufferSource });
    }

    step = 'Firebase token';
    const token = await getToken(getMessaging(app), { vapidKey, serviceWorkerRegistration: reg });
    if (!token) throw new Error('empty token');

    step = 'save token';
    await setDoc(doc(db, `users/${uid}/tokens/${token}`), {
      token, platform: isIOS ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'web', updatedAt: Date.now()
    });
    store.set(token);
    return 'on';
  } catch (e) {
    console.error(`push failed at "${step}"`, e);
    lastPushFailure = { step, error: errText(e), env: pushEnvironment(reg) };
    return 'push-failed';
  }
}

export async function disablePush(uid: string): Promise<PushStatus> {
  const token = store.get();
  store.set(null);
  if (token) {
    await deleteDoc(doc(db, `users/${uid}/tokens/${token}`)).catch(() => null);
    await deleteToken(getMessaging(app)).catch(() => null);
  }
  return 'off';
}

/** While the app is open, show pushes as a toast instead of a system notification. */
export async function listenForeground(show: (text: string) => void): Promise<void> {
  if (!(await supported())) return;
  onMessage(getMessaging(app), (m) => {
    const n = m.notification;
    if (n) show([n.title, n.body].filter(Boolean).join(' · '));
  });
}
