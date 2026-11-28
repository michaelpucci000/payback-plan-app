import { describe, expect, it } from 'vitest';
import {
  Entry, buildSchedule, daysInMonth, isReminderDay, isValidDate, monthIndex, parseCents, summarize, todayIn
} from '../../shared/plan';

const e = (kind: Entry['kind'], dollars: number, date: string, extra: Partial<Entry> = {}): Entry => ({
  id: Math.random().toString(36).slice(2), kind, cents: Math.round(dollars * 100), date, ...extra
});

// The mockup's sample data: $4,000 lent, $1,510 paid, payoff June 2027, today Nov 28 2026.
const sample = [
  e('debt', 3500, '2026-06-01'), e('debt', 500, '2026-08-14'),
  e('payment', 300, '2026-07-30'), e('payment', 300, '2026-08-29'), e('payment', 350, '2026-09-30'),
  e('payment', 310, '2026-10-28'), e('payment', 100, '2026-11-03'), e('payment', 150, '2026-11-20')
];

describe('summarize', () => {
  it('matches the mockup numbers', () => {
    const s = summarize(sample, '2027-06', '2026-11-28');
    expect(s.status).toBe('active');
    expect(s.lent).toBe(400000);
    expect(s.paid).toBe(151000);
    expect(s.balance).toBe(249000);
    expect(s.pct).toBe(38);
    expect(s.monthsLeft).toBe(8);
    expect(s.target).toBe(34250);
    expect(s.paidNow).toBe(25000);
    expect(s.leftThisMonth).toBe(9250);
    expect(s.futureMonths).toBe(7);
    expect(s.nextTarget).toBe(34250);
    expect(s.met).toBe(false);
  });

  it('lowers future months after an overpayment', () => {
    const s = summarize([...sample, e('payment', 500, '2026-11-25')], '2027-06', '2026-11-28');
    expect(s.met).toBe(true);
    expect(s.leftThisMonth).toBe(0);
    expect(s.nextTarget).toBe(Math.ceil((249000 - 50000) / 7));
    expect(s.nextTarget).toBeLessThan(s.target);
  });

  it('treats the payoff month as the last month', () => {
    const s = summarize(sample, '2026-11', '2026-11-28');
    expect(s.monthsLeft).toBe(1);
    expect(s.futureMonths).toBe(0);
    expect(s.target).toBe(249000 + 25000);
    expect(s.leftThisMonth).toBe(249000);
  });

  it('reports past due when the payoff month has passed', () => {
    expect(summarize(sample, '2026-10', '2026-11-28').status).toBe('pastDue');
  });

  it('spreads the balance over more months when the date is pushed back', () => {
    const before = summarize(sample, '2027-06', '2026-11-28');
    const after = summarize(sample, '2027-12', '2026-11-28');
    expect(after.monthsLeft).toBe(14);
    expect(after.target).toBeLessThan(before.target);
  });

  it('handles empty, no plan and paid off', () => {
    expect(summarize([], '2027-06', '2026-11-28').status).toBe('empty');
    expect(summarize(sample, null, '2026-11-28').status).toBe('noPlan');
    expect(summarize([e('debt', 100, '2026-01-01'), e('payment', 120, '2026-02-01')], '2027-01', '2026-11-28').status).toBe('paidOff');
  });

  it('ignores soft-deleted entries', () => {
    const s = summarize([...sample, e('payment', 999, '2026-11-10', { deleted: true })], '2027-06', '2026-11-28');
    expect(s.paid).toBe(151000);
  });
});

describe('buildSchedule', () => {
  it('runs from the first entry to the payoff month and adds up to the balance', () => {
    const s = summarize(sample, '2027-06', '2026-11-28');
    const rows = buildSchedule(sample, s);
    expect(rows[0].label).toBe('Oct 2026');
    expect(rows[0].paid).toBe(31000);
    expect(rows.at(-1)!.isEnd).toBe(true);
    expect(rows.find((r) => r.isNow)!.goal).toBe(34250);
    const futureGoals = rows.filter((r) => r.index > s.now).reduce((a, r) => a + (r.goal || 0), 0);
    expect(futureGoals).toBe(s.afterBal);
    expect(rows.filter((r) => r.isPast).every((r) => r.goal === null)).toBe(true);
  });
});

describe('dates and time zone', () => {
  it('uses Chicago time for the month boundary', () => {
    // 03:30 UTC on Dec 1 is still Nov 30 in Chicago.
    expect(todayIn('America/Chicago', new Date('2026-12-01T03:30:00Z'))).toBe('2026-11-30');
    expect(todayIn('UTC', new Date('2026-12-01T03:30:00Z'))).toBe('2026-12-01');
    expect(monthIndex('2026-11-30')).toBe(2026 * 12 + 10);
  });

  it('validates real calendar dates', () => {
    expect(isValidDate('2026-02-28')).toBe(true);
    expect(isValidDate('2026-02-29')).toBe(false);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2026-13-01')).toBe(false);
    expect(isValidDate('2026-1-01')).toBe(false);
  });

  it('picks the reminder day 5 days before month end', () => {
    expect(daysInMonth(monthIndex('2026-11'))).toBe(30);
    expect(isReminderDay('2026-11-25')).toBe(true);
    expect(isReminderDay('2026-11-26')).toBe(false);
    expect(isReminderDay('2027-02-23')).toBe(true);
    expect(isReminderDay('2026-12-26')).toBe(true);
  });

  it('parses typed amounts', () => {
    expect(parseCents('1,234.50')).toBe(123450);
    expect(parseCents('$75')).toBe(7500);
    expect(parseCents('0')).toBeNaN();
    expect(parseCents('abc')).toBeNaN();
  });
});
