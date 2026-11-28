// Payback math shared by the app and Cloud Functions.
// Ported from compute() and the schedule builder in the original Index.html.
// All "this month" logic runs in one time zone so both phones and the server agree.

export const TZ = 'America/Chicago';

/** The Schedule tab starts here; earlier months still count toward the totals. */
export const SCHEDULE_START = '2026-10';

export type Kind = 'debt' | 'payment';

export interface Entry {
  id: string;
  kind: Kind;
  cents: number;
  date: string; // YYYY-MM-DD
  note?: string;
  createdBy?: string;
  createdAt?: number;
  updatedBy?: string;
  updatedAt?: number;
  deleted?: boolean;
  imported?: boolean;
}

export type Status = 'empty' | 'paidOff' | 'noPlan' | 'pastDue' | 'active';

export interface Summary {
  status: Status;
  now: number; // month index of today
  lent: number;
  paid: number;
  paidNow: number;
  balance: number; // can be negative when overpaid
  pct: number; // 0-100, share of lent paid back
  end: number | null;
  monthsLeft: number; // including the current month
  target: number; // this month's goal
  leftThisMonth: number;
  afterBal: number; // balance once this month's goal is met
  futureMonths: number;
  nextTarget: number; // per-month goal after this month
  met: boolean;
}

export interface ScheduleRow {
  index: number;
  label: string;
  goal: number | null;
  paid: number;
  isPast: boolean;
  isNow: boolean;
  isEnd: boolean;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;

export function isValidDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1) return false;
  return d <= daysInMonth(y * 12 + mo - 1);
}

export function isValidMonth(s: string): boolean {
  const m = MONTH_RE.exec(s);
  return !!m && +m[2] >= 1 && +m[2] <= 12;
}

/** Today's calendar date in `tz`, as YYYY-MM-DD. */
export function todayIn(tz: string = TZ, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Month index (year * 12 + zero-based month) from "YYYY-MM" or "YYYY-MM-DD". */
export function monthIndex(s: string): number {
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  return y * 12 + m - 1;
}

export function monthKey(i: number): string {
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

export function daysInMonth(i: number): number {
  return new Date(Date.UTC(Math.floor(i / 12), (i % 12) + 1, 0)).getUTCDate();
}

export function monthLabel(i: number, style: 'short' | 'long' = 'short', withYear = true): string {
  const d = new Date(Date.UTC(Math.floor(i / 12), i % 12, 1));
  return d.toLocaleDateString('en-US', { month: style, year: withYear ? 'numeric' : undefined, timeZone: 'UTC' });
}

export function dayLabel(s: string, withYear = false): string {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: withYear ? 'numeric' : undefined, timeZone: 'UTC' });
}

const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export function money(cents: number): string {
  return fmt.format((cents || 0) / 100);
}

/** Parse "1,234.5" or "$75" into cents. Returns NaN when not a positive amount. */
export function parseCents(input: string): number {
  const v = Math.round(parseFloat(String(input).replace(/[$,\s]/g, '')) * 100);
  return Number.isFinite(v) && v > 0 ? v : NaN;
}

export function live(entries: Entry[]): Entry[] {
  return entries.filter((e) => !e.deleted);
}

export function summarize(all: Entry[], endDate: string | null | undefined, today: string): Summary {
  const entries = live(all);
  const now = monthIndex(today);
  let lent = 0, paid = 0, paidNow = 0;
  for (const e of entries) {
    if (e.kind === 'debt') lent += e.cents;
    else {
      paid += e.cents;
      if (monthIndex(e.date) === now) paidNow += e.cents;
    }
  }
  const balance = lent - paid;
  const pct = lent > 0 ? Math.min(100, Math.round((paid / lent) * 100)) : 0;
  const s: Summary = {
    status: 'active', now, lent, paid, paidNow, balance, pct,
    end: null, monthsLeft: 0, target: 0, leftThisMonth: 0, afterBal: Math.max(0, balance),
    futureMonths: 0, nextTarget: 0, met: false
  };
  if (lent === 0) { s.status = 'empty'; return s; }
  if (balance <= 0) { s.status = 'paidOff'; s.met = true; return s; }
  if (!endDate || !isValidMonth(endDate.slice(0, 7))) { s.status = 'noPlan'; return s; }
  s.end = monthIndex(endDate);
  s.monthsLeft = s.end - now + 1;
  if (s.monthsLeft < 1) { s.status = 'pastDue'; return s; }
  const startBal = Math.max(0, balance + paidNow);
  s.target = Math.ceil(startBal / s.monthsLeft);
  s.leftThisMonth = Math.max(0, s.target - paidNow);
  s.afterBal = Math.max(0, balance - s.leftThisMonth);
  s.futureMonths = s.monthsLeft - 1;
  s.nextTarget = s.futureMonths > 0 ? Math.ceil(s.afterBal / s.futureMonths) : 0;
  s.met = paidNow >= s.target;
  return s;
}

/** One row per month from SCHEDULE_START (or the first entry, if later) through the payoff month. */
export function buildSchedule(all: Entry[], s: Summary): ScheduleRow[] {
  const entries = live(all);
  if (!entries.length) return [];
  const paidBy: Record<number, number> = {};
  let first = s.now;
  for (const e of entries) {
    const i = monthIndex(e.date);
    first = Math.min(first, i);
    if (e.kind === 'payment') paidBy[i] = (paidBy[i] || 0) + e.cents;
  }
  first = Math.min(Math.max(first, monthIndex(SCHEDULE_START)), s.now);
  const last = s.end != null ? Math.max(s.end, s.now) : s.now;
  const planned = s.status === 'active';
  const rows: ScheduleRow[] = [];
  let remain = s.afterBal, left = s.futureMonths;
  for (let i = first; i <= last; i++) {
    let goal: number | null = null;
    if (planned) {
      if (i === s.now) goal = s.target;
      else if (i > s.now && left > 0) {
        goal = left === 1 ? remain : Math.ceil(remain / left);
        remain -= goal;
        left--;
      }
    }
    rows.push({ index: i, label: monthLabel(i), goal, paid: paidBy[i] || 0, isPast: i < s.now, isNow: i === s.now, isEnd: i === s.end });
  }
  return rows;
}

/** The month-end reminder goes out 5 days before the last day of the month. */
export function isReminderDay(today: string): boolean {
  const day = Number(today.slice(8, 10));
  return day === daysInMonth(monthIndex(today)) - 5;
}
