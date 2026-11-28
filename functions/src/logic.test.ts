import { describe, expect, it } from 'vitest';
import { classify, endDateChangedPush, ntfyMessage, NTFY_TOPIC_RE, paymentLoggedPush, reminderPush, roleUid, otherMember, firstName } from './logic';
import { summarize, Entry } from './plan';

const base = { kind: 'payment' as const, cents: 15000, date: '2026-11-20', note: 'Venmo', deleted: false };

const sample: Entry[] = [
  { id: 'a', kind: 'debt', cents: 400000, date: '2026-06-01' },
  { id: 'b', kind: 'payment', cents: 126000, date: '2026-10-28' },
  { id: 'c', kind: 'payment', cents: 25000, date: '2026-11-20' }
];

describe('classify', () => {
  it('detects each kind of change', () => {
    expect(classify(undefined, base)).toBe('create');
    expect(classify(base, { ...base, cents: 17500 })).toBe('edit');
    expect(classify(base, { ...base, deleted: true })).toBe('delete');
    expect(classify({ ...base, deleted: true }, base)).toBe('restore');
    expect(classify(base, { ...base, updatedAt: 5 })).toBeNull();
  });
});

describe('pushes', () => {
  it('tells the lender what is left after a payment', () => {
    const p = paymentLoggedPush('Sam', 15000, summarize(sample, '2027-06', '2026-11-28'));
    expect(p.title).toBe('Sam logged $150.00');
    expect(p.body).toBe('$2,490.00 left. $92.50 to go this month.');
  });

  it('describes a payoff date change', () => {
    expect(endDateChangedPush('Alex', '2027-05', '2027-06').body).toBe('Moved from May 2027 to June 2027.');
  });

  it('only reminds when the goal is not met', () => {
    const s = summarize(sample, '2027-06', '2026-11-25');
    expect(reminderPush(s, '2026-11-25')!.title).toBe('$92.50 to go this month');
    expect(reminderPush(s, '2026-11-25')!.body).toContain('Nov 30');
    const met = summarize([...sample, { id: 'd', kind: 'payment', cents: 10000, date: '2026-11-24' }], '2027-06', '2026-11-25');
    expect(reminderPush(met, '2026-11-25')).toBeNull();
  });
});

describe('members', () => {
  const m = { u1: { name: 'A', email: 'a@x', role: 'lender' as const }, u2: { name: 'B', email: 'b@x', role: 'borrower' as const } };
  it('finds people by role and the other person', () => {
    expect(roleUid(m, 'borrower')).toBe('u2');
    expect(otherMember(m, 'u2')).toBe('u1');
    expect(firstName('Jamie Lee Smith', 'X')).toBe('Jamie');
    expect(firstName('', 'X')).toBe('X');
  });
});

describe('ntfy', () => {
  const p = paymentLoggedPush('Sam', 15000, summarize(sample, '2027-06', '2026-11-28'));
  it('hides amounts and names unless asked', () => {
    const m = ntfyMessage(p, 'payback-abcdefghijklmnop', false, 'https://payback-plan.firebaseapp.com');
    expect(m).toEqual({ topic: 'payback-abcdefghijklmnop', title: 'New payment logged', message: 'Open Payback Plan to see it.', tags: ['moneybag'], click: 'https://payback-plan.firebaseapp.com/' });
    expect(JSON.stringify(m)).not.toMatch(/Sam|\$/);
  });
  it('shows amounts when switched on, and skips non-https click links', () => {
    const m = ntfyMessage(p, 'payback-abcdefghijklmnop', true, 'http://localhost:5173');
    expect(m.title).toBe('Sam logged $150.00');
    expect('click' in m).toBe(false);
  });
  it('only accepts long random-looking topics', () => {
    expect(NTFY_TOPIC_RE.test('payback-7f3k9q2m8xw1')).toBe(true);
    expect(NTFY_TOPIC_RE.test('short')).toBe(false);
    expect(NTFY_TOPIC_RE.test('has spaces in it here')).toBe(false);
  });
});
