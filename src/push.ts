import { deleteToken, getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import { app, db, firebaseConfig, useEmulators, vapidKey } from './firebase';

export type PushStatus = 'checking' | 'unsupported' | 'needs-install' | 'blocked' | 'on' | 'off';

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
  if (!(await supported())) return 'unsupported';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'blocked' : 'off';
  const reg = await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(app), { vapidKey, serviceWorkerRegistration: reg });
  if (!token) return 'off';
  await setDoc(doc(db, `users/${uid}/tokens/${token}`), {
    token, platform: isIOS ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'web', updatedAt: Date.now()
  });
  store.set(token);
  return 'on';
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
