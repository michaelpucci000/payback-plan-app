import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails, assertSucceeds, initializeTestEnvironment, RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, serverTimestamp, collection, addDoc } from 'firebase/firestore';

let env: RulesTestEnvironment;

const LENDER = 'lender-uid', BORROWER = 'borrower-uid', STRANGER = 'stranger-uid';

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-payback',
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 }
  });
});
afterAll(async () => { await env?.cleanup(); });

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'plans/main'), {
      endDate: '2027-06', tz: 'America/Chicago',
      members: {
        [LENDER]: { name: 'Lender', role: 'lender' },
        [BORROWER]: { name: 'Borrower', role: 'borrower' }
      }
    });
    await setDoc(doc(db, 'plans/main/entries/e1'), {
      kind: 'debt', cents: 400000, date: '2026-06-01', note: '', deleted: false,
      createdBy: LENDER, createdAt: new Date(), updatedBy: LENDER, updatedAt: new Date()
    });
    await setDoc(doc(db, 'plans/main/history/h1'), { action: 'create', by: LENDER });
  });
});

const as = (uid: string) => env.authenticatedContext(uid).firestore();

const newEntry = (uid: string, over: Record<string, unknown> = {}) => ({
  kind: 'payment', cents: 15000, date: '2026-11-20', note: 'Venmo', deleted: false,
  createdBy: uid, createdAt: serverTimestamp(), updatedBy: uid, updatedAt: serverTimestamp(), ...over
});

describe('membership', () => {
  it('lets members read and denies everyone else', async () => {
    await assertSucceeds(getDoc(doc(as(BORROWER), 'plans/main/entries/e1')));
    await assertFails(getDoc(doc(as(STRANGER), 'plans/main/entries/e1')));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'plans/main')));
  });

  it('does not let members add people or change roles', async () => {
    await assertFails(updateDoc(doc(as(LENDER), 'plans/main'), { [`members.${STRANGER}`]: { role: 'lender' } }));
  });
});

describe('entries', () => {
  it('accepts a valid payment', async () => {
    await assertSucceeds(addDoc(collection(as(BORROWER), 'plans/main/entries'), newEntry(BORROWER)));
  });

  it('rejects bad amounts, dates, notes and spoofed authors', async () => {
    const col = collection(as(BORROWER), 'plans/main/entries');
    await assertFails(addDoc(col, newEntry(BORROWER, { cents: 0 })));
    await assertFails(addDoc(col, newEntry(BORROWER, { cents: 12.5 })));
    await assertFails(addDoc(col, newEntry(BORROWER, { date: '2026-02-30' })));
    await assertFails(addDoc(col, newEntry(BORROWER, { date: '2026-13-01' })));
    await assertFails(addDoc(col, newEntry(BORROWER, { note: 'x'.repeat(81) })));
    await assertFails(addDoc(col, newEntry(BORROWER, { kind: 'gift' })));
    await assertFails(addDoc(col, newEntry(BORROWER, { createdBy: LENDER })));
    await assertFails(addDoc(col, newEntry(BORROWER, { extra: true })));
    await assertFails(addDoc(collection(as(STRANGER), 'plans/main/entries'), newEntry(STRANGER)));
  });

  it('accepts a leap day', async () => {
    await assertSucceeds(addDoc(collection(as(BORROWER), 'plans/main/entries'), newEntry(BORROWER, { date: '2028-02-29' })));
  });

  it('lets either person edit, soft delete and restore', async () => {
    const ref = doc(as(BORROWER), 'plans/main/entries/e1');
    await assertSucceeds(updateDoc(ref, { cents: 410000, updatedBy: BORROWER, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { deleted: true, updatedBy: BORROWER, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref, { deleted: false, updatedBy: BORROWER, updatedAt: serverTimestamp() }));
  });

  it('blocks rewriting the author and hard deletes', async () => {
    const ref = doc(as(BORROWER), 'plans/main/entries/e1');
    await assertFails(updateDoc(ref, { createdBy: BORROWER, updatedBy: BORROWER, updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(ref, { cents: 1, updatedBy: LENDER, updatedAt: serverTimestamp() }));
    await assertFails(deleteDoc(ref));
  });
});

describe('payoff date', () => {
  it('lets either person move it with attribution', async () => {
    await assertSucceeds(updateDoc(doc(as(BORROWER), 'plans/main'), {
      endDate: '2027-09', endDateUpdatedBy: BORROWER, endDateUpdatedAt: serverTimestamp()
    }));
  });
  it('rejects bad months and other fields', async () => {
    await assertFails(updateDoc(doc(as(BORROWER), 'plans/main'), { endDate: '2027-13', endDateUpdatedBy: BORROWER, endDateUpdatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(as(BORROWER), 'plans/main'), { tz: 'UTC' }));
  });
});

describe('history', () => {
  it('is read-only for clients', async () => {
    await assertSucceeds(getDoc(doc(as(LENDER), 'plans/main/history/h1')));
    await assertFails(setDoc(doc(as(LENDER), 'plans/main/history/h2'), { action: 'create' }));
    await assertFails(updateDoc(doc(as(LENDER), 'plans/main/history/h1'), { by: BORROWER }));
  });
});

describe('push tokens', () => {
  it('are private to each user', async () => {
    await assertSucceeds(setDoc(doc(as(BORROWER), `users/${BORROWER}/tokens/abc`), { token: 'abc', platform: 'ios', updatedAt: 1 }));
    await assertFails(setDoc(doc(as(LENDER), `users/${BORROWER}/tokens/xyz`), { token: 'xyz', platform: 'android', updatedAt: 1 }));
    await assertFails(getDoc(doc(as(LENDER), `users/${BORROWER}/tokens/abc`)));
  });
});

describe('ntfy settings', () => {
  it('are private to each user and validated', async () => {
    const ok = { topic: 'payback-abcdefghij123456', showAmounts: false, enabled: true, updatedAt: 1 };
    await assertSucceeds(setDoc(doc(as(LENDER), `users/${LENDER}/settings/ntfy`), ok));
    await assertFails(getDoc(doc(as(BORROWER), `users/${LENDER}/settings/ntfy`)));
    await assertFails(setDoc(doc(as(BORROWER), `users/${LENDER}/settings/ntfy`), ok));
    await assertFails(setDoc(doc(as(LENDER), `users/${LENDER}/settings/ntfy`), { ...ok, topic: 'short' }));
    await assertFails(setDoc(doc(as(LENDER), `users/${LENDER}/settings/ntfy`), { ...ok, extra: 1 }));
    await assertFails(setDoc(doc(as(LENDER), `users/${LENDER}/settings/ntfy`), { ...ok, enabled: 'yes' }));
  });
});
