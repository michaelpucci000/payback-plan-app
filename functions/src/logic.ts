// Pure helpers for the Cloud Functions, kept separate so they can be unit tested.
import { Entry, Summary, money, monthLabel, monthIndex, dayLabel } from './plan';

export type Role = 'lender' | 'borrower';
export interface Member { name: string; email: string; role: Role }
export type Members = Record<string, Member>;

export type EntryData = Omit<Entry, 'id'>;
export type Action = 'create' | 'edit' | 'delete' | 'restore';

const TRACKED: (keyof EntryData)[] = ['kind', 'cents', 'date', 'note'];

/** Work out what kind of change a write was, or null when nothing a person would care about changed. */
export function classify(before: EntryData | undefined, after: EntryData | undefined): Action | null {
  if (!before && after) return 'create';
  if (!before || !after) return null; // hard deletes are blocked by the rules
  if (!before.deleted && after.deleted) return 'delete';
  if (before.deleted && !after.deleted) return 'restore';
  return TRACKED.some((k) => before[k] !== after[k]) ? 'edit' : null;
}

/** Only the fields worth showing in the change log. */
export function pick(d: EntryData | undefined): Partial<EntryData> | null {
  if (!d) return null;
  return { kind: d.kind, cents: d.cents, date: d.date, note: d.note || '' };
}

export function otherMember(members: Members, uid: string): string | null {
  return Object.keys(members).find((k) => k !== uid) ?? null;
}

export function roleUid(members: Members, role: Role): string | null {
  return Object.keys(members).find((k) => members[k].role === role) ?? null;
}

export function firstName(name: string | undefined, fallback: string): string {
  const n = (name || '').trim().split(/\s+/)[0];
  return n || fallback;
}

export interface Push {
  title: string;
  body: string;
  link: string;
  /** Wording without amounts or names, for channels outside the app (ntfy) when amounts are hidden. */
  vague: { title: string; body: string };
}

export function paymentLoggedPush(byName: string, cents: number, s: Summary): Push {
  let body: string;
  if (s.status === 'paidOff') body = 'That pays it off.';
  else if (s.status === 'active') body = `${money(Math.max(0, s.balance))} left. ` + (s.met ? 'Goal met for this month.' : `${money(s.leftThisMonth)} to go this month.`);
  else body = `${money(Math.max(0, s.balance))} left.`;
  return { title: `${byName} logged ${money(cents)}`, body, link: '/', vague: { title: 'New payment logged', body: 'Open Payback Plan to see it.' } };
}

export function endDateChangedPush(byName: string, before: string | undefined, after: string): Push {
  const to = monthLabel(monthIndex(after), 'long');
  const body = before ? `Moved from ${monthLabel(monthIndex(before), 'long')} to ${to}.` : `Set to ${to}.`;
  return { title: `${byName} changed the payoff date`, body, link: '/schedule', vague: { title: 'Payoff date changed', body: 'Open Payback Plan to see the new schedule.' } };
}

export function reminderPush(s: Summary, today: string): Push | null {
  if (s.status !== 'active' || s.met) return null;
  const lastDay = dayLabel(`${today.slice(0, 7)}-${String(new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).getUTCDate()).padStart(2, '0')}`);
  return {
    title: `${money(s.leftThisMonth)} to go this month`,
    body: `This month's goal is ${money(s.target)}. Anything in by ${lastDay} keeps the plan on track.`,
    link: '/',
    vague: { title: 'Payment reminder', body: 'This month\'s goal isn\'t met yet. Open Payback Plan for details.' }
  };
}

export const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * The JSON body for publishing to ntfy.sh (https://docs.ntfy.sh/publish/#publish-as-json).
 * No click link: ntfy would open it as a browser tab rather than the home-screen app,
 * so tapping the alert just opens ntfy and the person opens Payback Plan themselves.
 */
export function ntfyMessage(push: Push, topic: string, showAmounts: boolean) {
  const text = showAmounts ? { title: push.title, body: push.body } : push.vague;
  return { topic, title: text.title, message: text.body, tags: ['moneybag'] };
}
