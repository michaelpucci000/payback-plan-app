import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { setGlobalOptions } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onDocumentUpdated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineString } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import { Entry, TZ, isReminderDay, summarize, todayIn } from './plan';
import {
  EntryData, Members, NTFY_TOPIC_RE, Push, classify, ntfyMessage, endDateChangedPush, firstName, otherMember, paymentLoggedPush, pick, reminderPush, roleUid
} from './logic';

initializeApp();
setGlobalOptions({ region: 'us-central1', maxInstances: 2 });

const db = getFirestore();
const PLAN = 'plans/main';

// Kept out of the public repo: set in functions/.env.<project> (written by CI from a GitHub secret).
const LENDER_EMAIL = defineString('LENDER_EMAIL');
const BORROWER_EMAIL = defineString('BORROWER_EMAIL');
const APP_URL = defineString('APP_URL', { default: '' });

async function loadPlan() {
  const snap = await db.doc(PLAN).get();
  const data = snap.data() || {};
  return { endDate: data.endDate as string | undefined, members: (data.members || {}) as Members };
}

async function loadEntries(): Promise<Entry[]> {
  const snap = await db.collection(`${PLAN}/entries`).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as EntryData) }));
}

async function sendTo(uid: string | null, push: Push): Promise<void> {
  if (!uid) return;
  await Promise.all([sendWebPush(uid, push), sendNtfy(uid, push)]);
}

/** Optional alerts through the ntfy app, for phones whose browser can't receive web push. */
async function sendNtfy(uid: string, push: Push): Promise<void> {
  const cfg = (await db.doc(`users/${uid}/settings/ntfy`).get()).data();
  if (!cfg || cfg.enabled === false || !NTFY_TOPIC_RE.test(String(cfg.topic || ''))) return;
  if (process.env.FUNCTIONS_EMULATOR === 'true') { logger.info('ntfy skipped in emulator', { uid }); return; }
  const res = await fetch('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ntfyMessage(push, cfg.topic, !!cfg.showAmounts, APP_URL.value() || ''))
  }).catch((e) => { logger.error('ntfy failed', e); return null; });
  if (res && !res.ok) logger.error('ntfy rejected', { status: res.status, body: await res.text().catch(() => '') });
}

async function sendWebPush(uid: string, push: Push): Promise<void> {
  const tokensSnap = await db.collection(`users/${uid}/tokens`).get();
  const tokens = tokensSnap.docs.map((d) => d.id);
  if (!tokens.length) return;
  const link = (APP_URL.value() || '') + push.link;
  const res = await getMessaging().sendEachForMulticast({
    tokens,
    notification: { title: push.title, body: push.body },
    webpush: {
      notification: { icon: '/icons/icon-192.png', badge: '/icons/badge-96.png' },
      fcmOptions: link.startsWith('https://') ? { link } : undefined
    },
    data: { link: push.link }
  });
  // Drop tokens for devices that uninstalled the app or revoked permission.
  await Promise.all(res.responses.map((r, i) => {
    const code = r.error?.code || '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-argument') || code.includes('invalid-registration-token')) {
      return db.doc(`users/${uid}/tokens/${tokens[i]}`).delete();
    }
    return null;
  }));
  logger.info('push sent', { uid, success: res.successCount, failure: res.failureCount });
}

/** First sign-in: adds the caller to the plan if their email is one of the two allowed ones. */
export const join = onCall(async (req) => {
  const auth = req.auth;
  if (!auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const email = String(auth.token.email || '').toLowerCase();
  if (!auth.token.email_verified) throw new HttpsError('permission-denied', 'This Google account has no verified email.');
  const lender = LENDER_EMAIL.value().trim().toLowerCase();
  const borrower = BORROWER_EMAIL.value().trim().toLowerCase();
  const role = email === lender ? 'lender' : email === borrower ? 'borrower' : null;
  if (!role) throw new HttpsError('permission-denied', 'This account is not part of this plan.');
  const name = firstName(auth.token.name as string | undefined, role === 'lender' ? 'Lender' : 'Borrower');
  await db.runTransaction(async (tx) => {
    const ref = db.doc(PLAN);
    const snap = await tx.get(ref);
    if (!snap.exists) tx.set(ref, { tz: TZ, endDate: null, members: {} });
    tx.set(ref, { members: { [auth.uid]: { name, email, role } } }, { merge: true });
  });
  return { role, name };
});

/** Writes the change log and tells the lender when a payment comes in. */
export const onEntryWrite = onDocumentWritten(`${PLAN}/entries/{entryId}`, async (event) => {
  const before = event.data?.before.data() as EntryData | undefined;
  const after = event.data?.after.data() as EntryData | undefined;
  const action = classify(before, after);
  if (!action) return;
  const by = after?.updatedBy || after?.createdBy || before?.updatedBy || '';
  await db.collection(`${PLAN}/history`).add({
    action, entryId: event.params.entryId, before: pick(before), after: pick(after), by,
    imported: !!after?.imported, at: FieldValue.serverTimestamp()
  });
  if (action !== 'create' || after?.kind !== 'payment' || after.imported) return;
  const { endDate, members } = await loadPlan();
  if (members[by]?.role !== 'borrower') return;
  const s = summarize(await loadEntries(), endDate, todayIn(TZ));
  await sendTo(roleUid(members, 'lender'), paymentLoggedPush(members[by].name, after.cents, s));
});

/** Logs payoff date changes and tells the other person. */
export const onPlanUpdate = onDocumentUpdated(PLAN, async (event) => {
  const before = event.data?.before.data() || {};
  const after = event.data?.after.data() || {};
  if (!after.endDate || before.endDate === after.endDate) return;
  const by = String(after.endDateUpdatedBy || '');
  await db.collection(`${PLAN}/history`).add({
    action: 'endDate', before: before.endDate || null, after: after.endDate, by, at: FieldValue.serverTimestamp()
  });
  const members = (after.members || {}) as Members;
  if (!members[by]) return;
  await sendTo(otherMember(members, by), endDateChangedPush(members[by].name, before.endDate, after.endDate));
});

/** Daily at 6 PM Central. On the day 5 days before month end, nudges the borrower if the goal isn't met. */
export const monthEndReminder = onSchedule({ schedule: '0 18 * * *', timeZone: TZ }, async () => {
  const today = todayIn(TZ);
  if (!isReminderDay(today)) return;
  const { endDate, members } = await loadPlan();
  const push = reminderPush(summarize(await loadEntries(), endDate, today), today);
  if (!push) { logger.info('reminder skipped: goal met or no active plan'); return; }
  await sendTo(roleUid(members, 'borrower'), push);
});

/** The Settings screen's "Send a test notification" button. */
export const sendTest = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const { members } = await loadPlan();
  if (!members[req.auth.uid]) throw new HttpsError('permission-denied', 'Not a member.');
  await sendTo(req.auth.uid, { title: 'Notifications are on', body: 'This is how Payback Plan will reach you.', link: '/settings', vague: { title: 'Notifications are on', body: 'This is how Payback Plan will reach you.' } });
  return { ok: true };
});
