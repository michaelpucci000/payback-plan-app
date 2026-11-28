import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider, connectAuthEmulator, getAuth, getRedirectResult, onAuthStateChanged, signInWithCredential, signInWithRedirect, signOut, User
} from 'firebase/auth';
import {
  connectFirestoreEmulator, initializeFirestore, persistentLocalCache, persistentMultipleTabManager
} from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';

const env = import.meta.env;
export const useEmulators = env.VITE_USE_EMULATORS === 'true';

export const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  // Must be the same host the app is served from (<project>.firebaseapp.com) so
  // redirect sign-in works on Safari and other browsers that block third-party storage.
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: env.VITE_FIREBASE_APP_ID
};
export const vapidKey: string = env.VITE_FIREBASE_VAPID_KEY || '';

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});
export const functions = getFunctions(app, 'us-central1');

if (useEmulators) {
  const host = location.hostname;
  connectAuthEmulator(auth, `http://${host}:9099`, { disableWarnings: true });
  connectFirestoreEmulator(db, host, 8080);
  connectFunctionsEmulator(functions, host, 5001);
  // Emulator only: sign in as a fake Google user without the account picker (used by the e2e tests).
  (window as unknown as { __signInAs: (email: string, name: string) => Promise<unknown> }).__signInAs = (email, name) =>
    signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({ sub: email, email, email_verified: true, name })));
}

export const joinPlan = httpsCallable<void, { role: 'lender' | 'borrower'; name: string }>(functions, 'join');
export const sendTestPush = httpsCallable<void, { ok: boolean }>(functions, 'sendTest');

export function signIn(): Promise<void> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return signInWithRedirect(auth, provider);
}

export function signOutUser(): Promise<void> {
  return signOut(auth);
}

export function watchAuth(cb: (u: User | null) => void): void {
  getRedirectResult(auth).catch(() => { /* surfaced through the auth state instead */ });
  onAuthStateChanged(auth, cb);
}
