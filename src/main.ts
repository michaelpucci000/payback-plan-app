import './styles.css';
import type { User } from 'firebase/auth';
import {
  Entry, Kind, TZ, buildSchedule, dayLabel, isValidDate, money, monthIndex, monthKey, monthLabel, parseCents, summarize, todayIn
} from '../shared/plan';
import { joinPlan, sendTestPush, signIn, signOutUser, watchAuth } from './firebase';
import { Data, HistoryEvent, Member, NtfySettings, Role, addEntry, editEntry, importEntries, newNtfyTopic, saveNtfy, setDeleted, setEndDate, subscribe, watchNtfy } from './store';
import { PushStatus, disablePush, enablePush, isIOS, isStandalone, lastPushFailure, listenForeground, pushStatus, registerServiceWorker } from './push';
import { SheetRow, parseSheetCsv, toCsv } from './csv';
import { icon } from './icons';

type Tab = 'home' | 'schedule' | 'activity' | 'settings';
type Theme = 'system' | 'light' | 'dark';

type Sheet =
  | { type: 'entry'; mode: 'add' | 'edit'; id?: string; kind: Kind; amt: string; date: string; note: string; showNote: boolean }
  | { type: 'payoff'; month: string; year: string; error?: string }
  | { type: 'install' }
  | { type: 'import'; rows: SheetRow[]; errors: string[]; fileName: string };

interface State {
  phase: 'loading' | 'signedOut' | 'joining' | 'denied' | 'ready';
  user: User | null;
  error: string;
  data: Data | null;
  tab: Tab;
  sheet: Sheet | null;
  toast: string;
  theme: Theme;
  push: PushStatus;
  installEvent: any;
  ntfy: NtfySettings | null;
}

const TABS: Tab[] = ['home', 'schedule', 'activity', 'settings'];
const tabFromPath = (): Tab => {
  const t = location.pathname.replace(/^\/+/, '').split('/')[0] as Tab;
  return TABS.includes(t) ? t : 'home';
};

const loadTheme = (): Theme => { try { return (localStorage.getItem('payback.theme') as Theme) || 'system'; } catch { return 'system'; } };

const S: State = {
  phase: 'loading', user: null, error: '', data: null, tab: tabFromPath(), sheet: null, toast: '',
  theme: loadTheme(), push: 'checking', installEvent: null, ntfy: null
};

const root = document.getElementById('app')!;
let unsub: (() => void) | null = null;
let unsubNtfy: (() => void) | null = null;
// Opens the ntfy help right after setting up a channel, so the first connection is easy.
let justSetUpNtfy = false;
let toastTimer = 0;
// Animate a sheet or toast only when it first appears, not on every re-render.
let lastSheet: Sheet | null = null;
let lastToast = '';

// ---------- helpers ----------

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function applyTheme() {
  if (S.theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', S.theme);
  const dark = S.theme === 'dark' || (S.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#121212' : '#F2F1EE');
}

function flash(msg: string) {
  S.toast = msg;
  render();
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { S.toast = ''; render(); }, 2800);
}

function saveFailed(err: unknown) {
  console.error(err);
  flash('That change did not save. Check your connection and try again.');
}

const today = () => todayIn(TZ);
const uid = () => S.user?.uid || '';
const members = (): Record<string, Member> => S.data?.plan?.members || {};
const me = (): Member | undefined => members()[uid()];
const myRole = (): Role => me()?.role || 'borrower';
const otherUid = () => Object.keys(members()).find((k) => k !== uid());
const otherName = () => { const o = otherUid(); return o ? members()[o].name : myRole() === 'lender' ? 'She' : 'They'; };
const nameOf = (id?: string) => (id && members()[id]?.name) || 'Someone';
const who = (id?: string) => (id === uid() ? 'You' : nameOf(id));
const byLine = (id?: string) => (id === uid() ? 'you' : nameOf(id));

function timeLabel(d: Date | null): string {
  if (!d) return 'Just now';
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TZ });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ });
  return `${date} · ${time}`;
}

function go(tab: Tab) {
  if (S.tab === tab) return;
  S.tab = tab;
  history.pushState({}, '', tab === 'home' ? '/' : `/${tab}`);
  render();
  window.scrollTo(0, 0);
}

// ---------- screens ----------

function signInView(): string {
  const msg = S.phase === 'denied'
    ? `<p class="banner">${esc(S.error || 'This Google account is not part of this plan.')} Sign in with the account you use for Payback Plan.</p>`
    : S.error ? `<p class="banner">${esc(S.error)}</p>` : '';
  const busy = S.phase === 'loading' || S.phase === 'joining';
  return `<div class="signin">
    <span class="mark" aria-hidden="true">$</span>
    <h1>Payback Plan</h1>
    <p class="muted" style="margin:0">Track what's lent, what's paid back, and what's left, together.</p>
    ${msg}
    <button class="primary" data-act="signin" ${busy ? 'disabled' : ''}>${busy ? 'Signing in…' : 'Sign in with Google'}</button>
  </div>`;
}

function header(): string {
  const d = S.data;
  let sync = 'Connecting…', cls = 'sync';
  if (d?.error) { sync = 'Offline'; cls += ' warn'; }
  else if (d && !navigator.onLine) { sync = 'Offline · changes will sync'; cls += ' warn'; }
  else if (d?.pending) sync = 'Saving…';
  else if (d?.syncedAt) sync = 'Synced ' + d.syncedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  else if (d && d.fromCache) sync = 'Offline · showing saved data';
  return `<header class="top">
    <span class="brand"><span class="mark" aria-hidden="true">$</span>Payback Plan</span>
    <span class="${cls}" role="status">${esc(sync)}</span>
  </header>`;
}

function homeView(entries: Entry[]): string {
  const t = today();
  const plan = S.data?.plan;
  const s = summarize(entries, plan?.endDate, t);
  const lender = myRole() === 'lender';
  const owed = s.balance < 0 ? `Overpaid by` : s.status === 'paidOff' ? 'Paid off' : 'Still owed';
  const payoff = plan?.endDate ? `Payoff ${monthLabel(monthIndex(plan.endDate), 'long')}` : 'No payoff date yet';
  const monthName = monthLabel(s.now, 'long', false);

  let month = '';
  if (s.status === 'empty') {
    month = `<p class="empty">${lender ? 'Tap + and add the amount lent as "Money lent" to start the plan.' : 'Nothing logged yet.'}</p>`;
  } else if (s.status === 'paidOff') {
    month = `<div class="row"><h2>${esc(monthName)}</h2><span class="pill ok">${icon('check', 14)} Paid off</span></div><p class="note">Nothing left to pay. Nice work, both of you.</p>`;
  } else if (s.status === 'noPlan') {
    month = `<div class="row"><h2>${esc(monthName)}</h2></div><p class="note">Pick a payoff date to see how much is needed each month.</p><button class="ghost-btn" data-act="payoff">Pick a payoff date</button>`;
  } else if (s.status === 'pastDue') {
    month = `<div class="row"><h2>${esc(monthName)}</h2><span class="pill warn">Past due</span></div><p class="note">The payoff date has passed with <b class="num">${money(s.balance)}</b> left. Pick a new date to spread the rest out.</p><button class="ghost-btn" data-act="payoff">Pick a new date</button>`;
  } else {
    const pct = s.target > 0 ? Math.min(100, Math.round((s.paidNow / s.target) * 100)) : 100;
    const left = s.futureMonths;
    const months = (n: number) => `${n} month${n === 1 ? '' : 's'}`;
    let note: string;
    if (left === 0) note = s.met ? 'This is the last month of the plan, and it is covered.' : `This is the last month of the plan. ${money(s.leftThisMonth)} clears it.`;
    else if (s.paidNow > s.target) note = `Paid ${money(s.paidNow - s.target)} over the goal, so the next ${months(left)} drop to ${money(s.nextTarget)}.`;
    else if (s.met) note = `Goal met for ${monthName}. ${months(left)} more at about ${money(s.nextTarget)}.`;
    else {
      const last = dayLabel(`${monthKey(s.now)}-${String(new Date(Date.UTC(Math.floor(s.now / 12), (s.now % 12) + 1, 0)).getUTCDate()).padStart(2, '0')}`);
      note = `If ${money(s.leftThisMonth)} more comes in by ${last}, the next ${months(left)} stay at ${money(s.nextTarget)}.`;
    }
    month = `<div class="row"><h2>${esc(monthName)}</h2>${s.met
      ? `<span class="pill ok">${icon('check', 14)} Goal met</span>`
      : `<span class="pill warn num">${money(s.leftThisMonth)} to go</span>`}</div>
      <div class="stats" style="padding:0">
        <div class="stat"><span>${lender ? 'Expected this month' : 'Your goal this month'}</span><b class="num" style="font-size:24px">${money(s.target)}</b></div>
        <div class="stat right" style="border:none"><span>Paid so far</span><b class="num" style="font-size:24px">${money(s.paidNow)}</b></div>
      </div>
      <div class="meter ${s.met ? 'met' : ''}" role="progressbar" aria-label="This month's goal" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
      <p class="note">${esc(note)}</p>`;
  }

  const recent = entries.filter((e) => !e.deleted)
    .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 3);

  return `<section aria-label="Balance">
    <div class="hero">
      <span class="sub">${owed}</span>
      <div class="balance num">${money(Math.abs(s.balance))}</div>
      <div class="bar" aria-hidden="true"><i style="width:${s.pct}%"></i></div>
      <div class="hero-foot"><span>${s.pct}% paid back</span><span>${esc(payoff)}</span></div>
    </div>
    <div class="stats">
      <div class="stat"><span>Total lent</span><b class="num">${money(s.lent)}</b></div>
      <div class="stat"><span>${lender ? `${esc(otherName())} has paid` : "You've paid"}</span><b class="num">${money(s.paid)}</b></div>
    </div>
  </section>
  <section class="card" aria-label="This month">${month}</section>
  <section class="list" aria-labelledby="recentH">
    <div class="list-head"><h2 id="recentH">Recent</h2>${recent.length ? '<button class="link" data-act="tab" data-arg="activity">See all</button>' : ''}</div>
    ${recent.length ? recent.map(entryRow).join('') : '<p class="empty">No entries yet.</p>'}
  </section>
  <button class="fab" data-act="add" aria-label="Add entry">${icon('plus', 28)}</button>`;
}

function entryRow(e: Entry): string {
  const title = e.kind === 'debt' ? 'Money lent' : 'Payment';
  const meta = [dayLabel(e.date), e.note, `by ${byLine(e.createdBy)}`].filter(Boolean).join(' · ');
  const amt = (e.kind === 'debt' ? '+' : '−') + money(e.cents);
  return `<button class="item" data-act="edit" data-arg="${esc(e.id)}" aria-label="Edit ${title} of ${amt} on ${dayLabel(e.date)}">
    <span class="t"><b>${title}</b><span>${esc(meta)}</span></span>
    <span class="amt num ${e.kind === 'debt' ? 'lent' : ''}">${amt}</span>
  </button>`;
}

function scheduleView(entries: Entry[]): string {
  const plan = S.data?.plan;
  const s = summarize(entries, plan?.endDate, today());
  const rows = buildSchedule(entries, s);
  const payoff = plan?.endDate ? monthLabel(monthIndex(plan.endDate), 'long') : 'Not set';
  let summary = '';
  if (s.status === 'active') {
    summary = s.futureMonths > 0
      ? `${s.monthsLeft} months left including ${monthLabel(s.now, 'long', false)}, about ${money(s.nextTarget)} a month after this one.`
      : `${monthLabel(s.now, 'long', false)} is the last month of the plan.`;
  } else if (s.status === 'pastDue') summary = 'The payoff date has passed. Pick a new one to spread out what is left.';
  else if (s.status === 'paidOff') summary = 'All paid off.';

  const body = rows.length ? rows.map((r) => {
    let v: string, pct = 0;
    if (r.isPast) { v = `${money(r.paid)} paid`; pct = r.paid > 0 ? 100 : 0; }
    else if (r.isNow) { v = r.goal != null ? `${money(r.paid)} of ${money(r.goal)}` : `${money(r.paid)} paid`; pct = r.goal ? Math.min(100, Math.round((r.paid / r.goal) * 100)) : r.paid ? 100 : 0; }
    else { v = r.goal != null ? money(r.goal) : ''; }
    const cls = ['sched-row', r.isPast ? 'past' : '', r.isNow ? 'now' : '', r.isNow && s.met ? 'met' : ''].join(' ');
    return `<div class="${cls}">
      <span class="m">${esc(r.label)}${r.isEnd ? `<span style="color:var(--fill)" role="img" aria-label="Payoff month">${icon('flag', 15)}</span>` : ''}</span>
      <span class="track"><i style="width:${pct}%"></i></span>
      <span class="v num">${esc(v)}</span>
    </div>`;
  }).join('') : '<p class="empty">Months will appear here once there are entries.</p>';

  return `<h1>Schedule</h1>
    <div class="payoff">
      <span><span class="muted" style="font-size:13px">Paid off by</span><b>${esc(payoff)}</b></span>
      <button class="chip" data-act="payoff">Change ${icon('chevron', 16)}</button>
    </div>
    ${summary ? `<p class="note" style="margin-bottom:10px">${esc(summary)}</p>` : ''}
    <div>${body}</div>
    ${s.status === 'active' && s.futureMonths > 0 ? `<p class="note" style="font-size:13px;margin-top:12px">Future months assume ${esc(monthLabel(s.now, 'long', false))}'s goal is met. They update as payments come in.</p>` : ''}`;
}

function describe(ev: HistoryEvent, entries: Map<string, Entry>): { text: string; detail: string; amt: string; money: boolean; struck: boolean; restore?: string; restored?: boolean; edit?: string } {
  const noun = (k?: Kind) => (k === 'debt' ? 'loan entry' : 'payment');
  const a = ev.after || {}, b = ev.before || {};
  const current = ev.entryId ? entries.get(ev.entryId) : undefined;
  const canEdit = current && !current.deleted ? current.id : undefined;
  const sign = (k: Kind, c: number) => (k === 'debt' ? '+' : '−') + money(c);
  switch (ev.action) {
    case 'create':
      return { text: ev.imported ? (a.kind === 'debt' ? 'imported money lent' : 'imported a payment') : a.kind === 'debt' ? 'added money lent' : 'logged a payment', detail: [dayLabel(a.date), a.note].filter(Boolean).join(' · '), amt: sign(a.kind, a.cents), money: true, struck: false, edit: canEdit };
    case 'edit': {
      const ch: string[] = [];
      if (a.cents !== b.cents) ch.push(`${money(b.cents)} → ${money(a.cents)}`);
      if (a.date !== b.date) ch.push(`${dayLabel(b.date)} → ${dayLabel(a.date)}`);
      if (a.kind !== b.kind) ch.push(a.kind === 'debt' ? 'now money lent' : 'now a payment');
      if ((a.note || '') !== (b.note || '')) ch.push(a.note ? `note "${a.note}"` : 'note removed');
      return { text: `edited a ${noun(b.kind)}`, detail: `${dayLabel(b.date)} · ${ch.join(', ')}`, amt: '', money: false, struck: false, edit: canEdit };
    }
    case 'delete':
      return { text: `deleted a ${noun(a.kind)}`, detail: [dayLabel(a.date), a.note].filter(Boolean).join(' · '), amt: money(a.cents), money: false, struck: true,
        restore: current?.deleted ? current.id : undefined, restored: !!current && !current.deleted };
    case 'restore':
      return { text: `restored a ${noun(a.kind)}`, detail: dayLabel(a.date), amt: sign(a.kind, a.cents), money: true, struck: false, edit: canEdit };
    case 'endDate': {
      const to = monthLabel(monthIndex(String(ev.after)), 'long');
      return { text: 'moved the payoff date', detail: ev.before ? `${monthLabel(monthIndex(String(ev.before)), 'long')} → ${to}` : `Set to ${to}`, amt: '', money: false, struck: false };
    }
  }
}

function activityView(entries: Entry[]): string {
  const byId = new Map(entries.map((e) => [e.id, e]));
  // Newest first. Entries saved together (like a Sheet import) share a timestamp,
  // so within the same moment list them by the entry's own date, newest first.
  const events = [...(S.data?.history || [])].sort((x, y) =>
    (y.at?.getTime() ?? Infinity) - (x.at?.getTime() ?? Infinity) ||
    String(y.after?.date || '').localeCompare(String(x.after?.date || '')));
  const rows = events.map((ev) => {
    const d = describe(ev, byId);
    const inner = `<span class="dot ${d.money ? 'money' : ''}"></span>
      <span class="body"><span style="font-size:15px;color:var(--ink)"><b style="font-weight:600">${esc(who(ev.by))}</b> ${esc(d.text)}</span>
        <span>${esc(d.detail)}</span><small>${esc(timeLabel(ev.at))}</small></span>`;
    const side = `<span class="side">
        ${d.amt ? `<span class="amt num ${d.struck && !d.restored ? 'struck' : ''}">${esc(d.amt)}</span>` : ''}
        ${d.restore ? `<button class="ghost-btn" style="min-height:36px" data-act="restore" data-arg="${esc(d.restore)}">Restore</button>` : ''}
        ${d.restored ? '<span class="restored">Restored</span>' : ''}
      </span>`;
    return d.edit
      ? `<div class="act"><button class="act-btn" data-act="edit" data-arg="${esc(d.edit)}" aria-label="Edit this entry">${inner}</button>${side}</div>`
      : `<div class="act">${inner}${side}</div>`;
  });
  return `<h1>Activity</h1>${rows.length ? rows.join('') : '<p class="empty">Every change either of you makes shows up here.</p>'}`;
}

function settingsView(): string {
  const lender = myRole() === 'lender';
  const plan = S.data?.plan;
  const title = lender ? `When ${otherUid() ? otherName() : 'she'} logs a payment` : 'Month-end reminder';
  const sub: Record<PushStatus, string> = {
    checking: 'Checking…',
    on: lender ? 'On for this phone. Payoff date changes too.' : 'On for this phone. 5 days before month end at 6 PM, only if the goal is not met.',
    off: lender ? 'A push with the amount and what is left' : '5 days before month end at 6 PM, only if the goal is not met',
    blocked: 'Blocked in your phone settings. Allow notifications for this app, then try again.',
    'needs-install': 'Add Payback Plan to your Home Screen first.',
    unsupported: 'Not available in this browser.',
    'push-failed': 'This browser couldn\'t set up notifications. Details below.'
  };
  const pushOn = S.push === 'on';
  const canToggle = S.push === 'on' || S.push === 'off' || S.push === 'needs-install' || S.push === 'push-failed';
  const fail = S.push === 'push-failed' ? lastPushFailure : null;
  const install = !isStandalone ? `<div class="set-row"><span class="t"><b>Install the app</b><span>${isIOS ? 'In Safari or Chrome: Share, then Add to Home Screen' : 'Adds it to your home screen'}</span></span>
      <button class="ghost-btn" data-act="install">${S.installEvent ? 'Install' : 'How'}</button></div>` : '';
  const themes: Theme[] = ['system', 'light', 'dark'];
  const notifications = S.ntfy ? ntfyNotifications(title) : `
      <div class="set-row"><span class="t"><b>${esc(title)}</b><span>${esc(sub[S.push])}</span></span>
        <button class="switch" role="switch" aria-checked="${pushOn}" aria-label="${esc(title)}" data-act="push" ${canToggle ? '' : 'disabled'}><i></i></button></div>
      ${fail ? `<div class="banner" style="margin:0 0 10px;font-size:13px;overflow-wrap:anywhere"><b>Failed at:</b> ${esc(fail.step)}<br><b>Error:</b> ${esc(fail.error)}<br><b>Browser:</b> ${esc(fail.env)}</div>` : ''}
      ${!isIOS && S.push !== 'on' && S.push !== 'checking' ? '<div class="set-row"><span class="t"><b>Use the ntfy app instead</b><span>A free app that shows the alerts when this browser can&#39;t.</span></span><button class="ghost-btn" data-act="ntfy-setup">Set up</button></div>' : ''}
      ${pushOn ? '<div class="set-row"><span>Send a test notification</span><button class="ghost-btn" data-act="testpush">Send</button></div>' : ''}`;
  return `<h1>Settings</h1>
    <section class="set"><h2 class="label">Notifications</h2>
      ${notifications}
      ${install}
    </section>
    <section class="set"><h2 class="label">Appearance</h2>
      <div class="seg" role="group" aria-label="Appearance">${themes.map((t) => `<button aria-pressed="${S.theme === t}" data-act="theme" data-arg="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    </section>
    <section class="set"><h2 class="label">Plan</h2>
      <button class="set-row" style="width:100%;background:none;border-left:0;border-right:0;border-bottom:0;text-align:left" data-act="payoff"><span>Paid off by</span><span class="muted">${esc(plan?.endDate ? monthLabel(monthIndex(plan.endDate), 'long') : 'Not set')}</span></button>
      <div class="set-row"><span>Months count in</span><span class="muted">US Central time</span></div>
      <div class="set-row"><span>You${me() ? ` (${esc(me()!.name)})` : ''}</span><span class="muted">${lender ? 'Lender' : 'Paying back'}</span></div>
      <div class="set-row"><span>${esc(otherUid() ? otherName() : 'The other person')}</span><span class="muted">${otherUid() ? (lender ? 'Paying back' : 'Lender') : 'Has not signed in yet'}</span></div>
    </section>
    <section class="set">
      ${lender ? '<button class="wide-btn" data-act="import">Import from the old Sheet</button>' : ''}
      <button class="wide-btn" data-act="export">Export as CSV</button>
      <button class="text-btn" data-act="signout">Sign out</button>
    </section>`;
}

/** Notifications for someone using the ntfy app: one switch, plus help only if alerts stop arriving. */
function ntfyNotifications(title: string): string {
  const n = S.ntfy!;
  const help = `<details class="help" ${justSetUpNtfy ? 'open' : ''}>
      <summary>${justSetUpNtfy ? 'Connect the ntfy app' : 'Not getting alerts?'}</summary>
      <p>In the ntfy app, make sure you're subscribed to this channel. Tap <b>Open in ntfy</b>, or tap + in ntfy and paste the channel name.</p>
      <p class="num" style="color:var(--ink);overflow-wrap:anywhere">${esc(n.topic)}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="ghost-btn" style="display:inline-grid;place-items:center;text-decoration:none;color:inherit" href="${esc(`ntfy://ntfy.sh/${n.topic}`)}">Open in ntfy</a>
        <button class="ghost-btn" data-act="ntfy-copy">Copy</button>
        <a class="ghost-btn" style="display:inline-grid;place-items:center;text-decoration:none;color:inherit" href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noopener">Get ntfy</a>
      </div>
    </details>`;
  return `<div class="set-row"><span class="t"><b>${esc(title)}</b><span>${n.enabled ? 'On, through the ntfy app' : 'Off'}</span></span>
      <button class="switch" role="switch" aria-checked="${n.enabled}" aria-label="${esc(title)}" data-act="ntfy-toggle"><i></i></button></div>
    ${n.enabled ? `<div class="set-row"><span class="t"><b>Show amounts and names</b><span>${n.showAmounts ? 'e.g. &quot;Sam logged $150.00 · $2,340.00 left&quot;' : 'Off: alerts just say &quot;New payment logged&quot;'}</span></span>
      <button class="switch" role="switch" aria-checked="${n.showAmounts}" aria-label="Show amounts and names in ntfy alerts" data-act="ntfy-amounts"><i></i></button></div>
    <div class="set-row"><span>Send a test notification</span><button class="ghost-btn" data-act="testpush">Send</button></div>
    ${help}` : ''}`;
}

function tabsView(): string {
  const item = (t: Tab, label: string) => `<button class="tab" data-act="tab" data-arg="${t}" ${S.tab === t ? 'aria-current="page"' : ''}>${icon(t, 24)}${label}</button>`;
  return `<nav class="tabs" aria-label="Main"><div class="tabs-in">${item('home', 'Home')}${item('schedule', 'Schedule')}${item('activity', 'Activity')}${item('settings', 'Settings')}</div></nav>`;
}

// ---------- sheets ----------

function entrySheet(sh: Extract<Sheet, { type: 'entry' }>): string {
  const cents = parseCents(sh.amt || '0');
  const parts = (sh.amt || '0').split('.');
  const shown = Number(parts[0] || '0').toLocaleString('en-US') + (parts.length > 1 ? '.' + parts[1] : '');
  const dateText = sh.date === today() ? `Today, ${dayLabel(sh.date)}` : dayLabel(sh.date, true);
  const title = sh.mode === 'edit' ? 'Edit entry' : sh.kind === 'debt' ? 'Add money lent' : 'Log a payment';
  const submit = sh.mode === 'edit' ? 'Save changes' : sh.kind === 'debt' ? 'Add money lent' : 'Log payment';
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'back'];
  return `<div class="row"><h2 id="sheetH">${title}</h2><button class="close" data-act="close" aria-label="Close">${icon('x', 18)}</button></div>
    <div class="seg" role="group" aria-label="Entry type">
      <button aria-pressed="${sh.kind === 'payment'}" data-act="kind" data-arg="payment">Payment</button>
      <button aria-pressed="${sh.kind === 'debt'}" data-act="kind" data-arg="debt">Money lent</button>
    </div>
    <div class="amount num" aria-live="polite"><span class="cur">$</span><span class="val ${cents > 0 ? '' : 'zero'}">${esc(shown)}</span></div>
    <div class="chips">
      <label class="chip" style="position:relative">${icon('calendar', 16)} <span>${esc(dateText)}</span>
        <input type="date" id="entryDate" value="${esc(sh.date)}" aria-label="Date"></label>
      ${sh.showNote ? '' : `<button class="chip" data-act="shownote">${icon('pencil', 16)} ${esc(sh.note || 'Add note')}</button>`}
    </div>
    ${sh.showNote ? `<input class="field" id="entryNote" maxlength="80" placeholder="e.g. Venmo" value="${esc(sh.note)}" aria-label="Note" autocomplete="off">` : ''}
    <div class="keys">${keys.map((k) => `<button data-act="key" data-arg="${k}" aria-label="${k === 'back' ? 'Delete digit' : k === '.' ? 'Decimal point' : k}">${k === 'back' ? icon('back', 26) : k}</button>`).join('')}</div>
    <button class="primary" data-act="save" ${cents > 0 ? '' : 'disabled'}>${submit}</button>
    ${sh.mode === 'edit' ? '<button class="text-btn" style="margin-top:-6px" data-act="delete">Delete entry</button>' : ''}`;
}

function payoffSheet(sh: Extract<Sheet, { type: 'payoff' }>): string {
  const y0 = new Date().getFullYear();
  const years = Array.from({ length: 11 }, (_, i) => String(y0 + i));
  if (sh.year && !years.includes(sh.year)) years.unshift(sh.year);
  const months = Array.from({ length: 12 }, (_, i) => [String(i + 1).padStart(2, '0'), monthLabel(2000 * 12 + i, 'long', false)]);
  return `<div class="row"><h2 id="sheetH">Paid off by</h2><button class="close" data-act="close" aria-label="Close">${icon('x', 18)}</button></div>
    <p class="note">The monthly goal spreads what is left evenly through the end of this month. ${esc(otherName())} gets a notification when it changes.</p>
    <div class="selects">
      <select id="payMonth" aria-label="Month"><option value="">Month</option>${months.map(([v, l]) => `<option value="${v}" ${sh.month === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="payYear" aria-label="Year"><option value="">Year</option>${years.map((y) => `<option value="${y}" ${sh.year === y ? 'selected' : ''}>${y}</option>`).join('')}</select>
    </div>
    ${sh.error ? `<p class="banner">${esc(sh.error)}</p>` : ''}
    <button class="primary" data-act="savepayoff">Save</button>`;
}

function installSheet(): string {
  const steps = isIOS
    ? '<li>Open this page in Safari or Chrome.</li><li>Tap the Share button (in Chrome it is at the top right).</li><li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open Payback Plan from your Home Screen and turn on notifications in Settings.</li>'
    : '<li>Open this page in your browser.</li><li>Open the browser menu (usually ⋮ or ☰).</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Open Payback Plan from your home screen.</li>';
  return `<div class="row"><h2 id="sheetH">Add to Home Screen</h2><button class="close" data-act="close" aria-label="Close">${icon('x', 18)}</button></div>
    <p class="note">${isIOS ? 'iPhone only sends notifications to web apps that are on the Home Screen.' : 'It opens full screen, like any other app.'}</p>
    <ol class="steps">${steps}</ol>
    <button class="primary" data-act="close">Got it</button>`;
}

function importSheet(sh: Extract<Sheet, { type: 'import' }>): string {
  const lent = sh.rows.filter((r) => r.kind === 'debt').reduce((a, r) => a + r.cents, 0);
  const paid = sh.rows.filter((r) => r.kind === 'payment').reduce((a, r) => a + r.cents, 0);
  const have = new Set((S.data?.entries || []).map((e) => e.id));
  const fresh = sh.rows.filter((r) => !have.has(`sheet-${r.sheetId}`));
  return `<div class="row"><h2 id="sheetH">Import from the Sheet</h2><button class="close" data-act="close" aria-label="Close">${icon('x', 18)}</button></div>
    <p class="note">In the old spreadsheet, open the <b>Entries</b> tab and choose File, Download, Comma-separated values (.csv). Then pick that file here.</p>
    <label class="wide-btn" style="display:grid;place-items:center">Choose CSV file<input type="file" id="importFile" accept=".csv,text/csv" class="sr"></label>
    ${sh.fileName ? `<div class="card" style="gap:6px">
      <b>${esc(sh.fileName)}</b>
      <span class="note">${sh.rows.length} entries: ${money(lent)} lent, ${money(paid)} paid, ${money(lent - paid)} still owed.</span>
      ${fresh.length < sh.rows.length ? `<span class="note">${sh.rows.length - fresh.length} already imported, they will be skipped.</span>` : ''}
    </div>` : ''}
    ${sh.errors.length ? `<p class="banner">${sh.errors.slice(0, 4).map(esc).join('<br>')}${sh.errors.length > 4 ? `<br>and ${sh.errors.length - 4} more` : ''}</p>` : ''}
    <button class="primary" data-act="doimport" ${fresh.length ? '' : 'disabled'}>${fresh.length ? `Import ${fresh.length} entries` : 'Import'}</button>`;
}

function sheetView(): string {
  const sh = S.sheet;
  if (!sh) { lastSheet = null; return ''; }
  const inner = sh.type === 'entry' ? entrySheet(sh) : sh.type === 'payoff' ? payoffSheet(sh) : sh.type === 'install' ? installSheet() : importSheet(sh);
  const enter = sh !== lastSheet ? ' enter' : '';
  lastSheet = sh;
  return `<div class="scrim${enter}" data-act="close"></div><div class="sheet${enter}" role="dialog" aria-modal="true" aria-labelledby="sheetH"><span class="handle" aria-hidden="true"></span>${inner}</div>`;
}

function toastView(): string {
  if (!S.toast) { lastToast = ''; return ''; }
  const enter = S.toast !== lastToast ? ' enter' : '';
  lastToast = S.toast;
  return `<div class="toast${enter}" role="status">${esc(S.toast)}</div>`;
}

// ---------- render ----------

function render() {
  const keepFocus = document.activeElement?.id;
  if (S.phase !== 'ready') {
    root.innerHTML = signInView();
    return;
  }
  const entries = S.data?.entries || [];
  let body = '';
  if (!S.data || (S.data.fromCache && !S.data.plan)) body = '<p class="empty">Loading…</p>';
  else if (S.tab === 'home') body = homeView(entries);
  else if (S.tab === 'schedule') body = scheduleView(entries);
  else if (S.tab === 'activity') body = activityView(entries);
  else body = settingsView();
  root.innerHTML = `<div class="app">${header()}<main>${body}</main></div>${tabsView()}${sheetView()}${toastView()}`;
  if (keepFocus) (document.getElementById(keepFocus) as HTMLElement | null)?.focus();
}

// ---------- actions ----------

function openEntry(mode: 'add' | 'edit', id?: string) {
  if (mode === 'edit') {
    const e = S.data?.entries.find((x) => x.id === id);
    if (!e) return;
    S.sheet = { type: 'entry', mode, id, kind: e.kind, amt: (e.cents / 100).toFixed(2).replace(/\.00$/, ''), date: e.date, note: e.note || '', showNote: false };
  } else {
    S.sheet = { type: 'entry', mode, kind: 'payment', amt: '', date: today(), note: '', showNote: false };
  }
  render();
}

function pressKey(k: string) {
  const sh = S.sheet;
  if (sh?.type !== 'entry') return;
  let a = sh.amt;
  if (k === 'back') a = a.slice(0, -1);
  else if (k === '.') { if (!a.includes('.')) a = (a || '0') + '.'; }
  else {
    if (a.includes('.') && a.split('.')[1].length >= 2) return;
    if (a.replace('.', '').length >= 7) return;
    a = a === '0' ? k : a + k;
  }
  sh.amt = a;
  render();
}

function saveEntry() {
  const sh = S.sheet;
  if (sh?.type !== 'entry') return;
  const cents = parseCents(sh.amt);
  if (!(cents > 0) || !isValidDate(sh.date)) return;
  const data = { kind: sh.kind, cents, date: sh.date, note: sh.note.trim() };
  // Writes resolve once the server confirms, so close right away and let the offline cache show the change.
  const p = sh.mode === 'edit' && sh.id ? editEntry(uid(), sh.id, data) : addEntry(uid(), data);
  p.catch(saveFailed);
  S.sheet = null;
  flash(sh.mode === 'edit' ? 'Changes saved' : `${sh.kind === 'debt' ? 'Money lent' : 'Payment'} logged · ${money(cents)}`);
}

function savePayoff() {
  const sh = S.sheet;
  if (sh?.type !== 'payoff') return;
  if (!sh.month || !sh.year) { sh.error = 'Pick a month and a year.'; render(); return; }
  const v = `${sh.year}-${sh.month}`;
  if (monthIndex(v) < monthIndex(today())) { sh.error = 'Pick this month or a later one.'; render(); return; }
  setEndDate(uid(), v).catch(saveFailed);
  S.sheet = null;
  flash(`Payoff date set to ${monthLabel(monthIndex(v), 'long')}`);
}

async function togglePush() {
  if (S.push === 'needs-install') { S.sheet = { type: 'install' }; render(); return; }
  const was = S.push;
  S.push = 'checking'; render();
  try {
    S.push = was === 'on' ? await disablePush(uid()) : await enablePush(uid());
    if (S.push === 'on') flash('Notifications are on for this phone');
    else if (S.push === 'push-failed') flash('Notifications could not be turned on. See the details in Settings.');
  } catch (e) {
    console.error(e);
    S.push = await pushStatus();
    flash('Could not turn on notifications. Try again in a moment.');
  }
  render();
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function runImport() {
  const sh = S.sheet;
  if (sh?.type !== 'import') return;
  const have = new Set((S.data?.entries || []).map((e) => e.id));
  const fresh = sh.rows.filter((r) => !have.has(`sheet-${r.sheetId}`));
  S.sheet = null;
  flash(`Importing ${fresh.length} entries…`);
  try { await importEntries(uid(), fresh); flash(`Imported ${fresh.length} entries. Check the totals against the Sheet.`); }
  catch (e) { saveFailed(e); }
}

root.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!el || (el as HTMLButtonElement).disabled) return;
  const arg = el.dataset.arg || '';
  switch (el.dataset.act) {
    case 'signin': S.error = ''; signIn().catch((e) => { S.error = e.message; render(); }); break;
    case 'signout': unsub?.(); unsub = null; S.data = null; signOutUser(); break;
    case 'tab': go(arg as Tab); break;
    case 'add': openEntry('add'); break;
    case 'edit': openEntry('edit', arg); break;
    case 'close': S.sheet = null; render(); break;
    case 'kind': if (S.sheet?.type === 'entry') { S.sheet.kind = arg as Kind; render(); } break;
    case 'key': pressKey(arg); break;
    case 'shownote': if (S.sheet?.type === 'entry') { S.sheet.showNote = true; render(); document.getElementById('entryNote')?.focus(); } break;
    case 'save': saveEntry(); break;
    case 'delete': {
      const sh = S.sheet;
      if (sh?.type === 'entry' && sh.id) { setDeleted(uid(), sh.id, true).catch(saveFailed); S.sheet = null; flash('Entry deleted. You can restore it from Activity.'); }
      break;
    }
    case 'restore': setDeleted(uid(), arg, false).catch(saveFailed); flash('Entry restored'); break;
    case 'payoff': {
      const v = S.data?.plan?.endDate || '';
      S.sheet = { type: 'payoff', year: v.slice(0, 4), month: v.slice(5, 7) }; render(); break;
    }
    case 'savepayoff': savePayoff(); break;
    case 'push': togglePush(); break;
    case 'ntfy-setup': {
      const n = { topic: newNtfyTopic(), showAmounts: false, enabled: true };
      justSetUpNtfy = true;
      S.ntfy = n; render();
      saveNtfy(uid(), n).catch(saveFailed);
      break;
    }
    case 'ntfy-amounts':
      if (S.ntfy) { const n = { ...S.ntfy, showAmounts: !S.ntfy.showAmounts }; S.ntfy = n; render(); saveNtfy(uid(), n).catch(saveFailed); }
      break;
    case 'ntfy-copy':
      if (S.ntfy) navigator.clipboard?.writeText(S.ntfy.topic).then(() => flash('Channel copied'), () => flash('Copy failed. Select the channel name instead.'));
      break;
    case 'ntfy-toggle':
      if (S.ntfy) {
        const n = { ...S.ntfy, enabled: !S.ntfy.enabled };
        justSetUpNtfy = false;
        S.ntfy = n; render(); saveNtfy(uid(), n).catch(saveFailed);
        flash(n.enabled ? 'Notifications on' : 'Notifications off');
      }
      break;
    case 'testpush': sendTestPush().then(() => flash('Test notification sent')).catch(() => flash('Could not send a test right now.')); break;
    case 'install':
      if (S.installEvent) { S.installEvent.prompt(); S.installEvent = null; render(); }
      else { S.sheet = { type: 'install' }; render(); }
      break;
    case 'theme': S.theme = arg as Theme; try { localStorage.setItem('payback.theme', S.theme); } catch { /* ignore */ } applyTheme(); render(); break;
    case 'export': download(`payback-plan-${today()}.csv`, toCsv(S.data?.entries || [], nameOf)); break;
    case 'import': S.sheet = { type: 'import', rows: [], errors: [], fileName: '' }; render(); break;
    case 'doimport': runImport(); break;
  }
});

root.addEventListener('change', async (ev) => {
  const t = ev.target as HTMLInputElement;
  const sh = S.sheet;
  if (t.id === 'entryDate' && sh?.type === 'entry' && isValidDate(t.value)) { sh.date = t.value; render(); }
  if (t.id === 'payMonth' && sh?.type === 'payoff') { sh.month = t.value; sh.error = undefined; }
  if (t.id === 'payYear' && sh?.type === 'payoff') { sh.year = t.value; sh.error = undefined; }
  if (t.id === 'importFile' && sh?.type === 'import' && t.files?.[0]) {
    const f = t.files[0];
    const { rows, errors } = parseSheetCsv(await f.text());
    S.sheet = { type: 'import', rows, errors, fileName: f.name };
    render();
  }
});

root.addEventListener('input', (ev) => {
  const t = ev.target as HTMLInputElement;
  if (t.id === 'entryNote' && S.sheet?.type === 'entry') S.sheet.note = t.value.slice(0, 80);
});

// The date chip opens the system date picker.
root.addEventListener('click', (ev) => {
  const chip = (ev.target as HTMLElement).closest('label.chip');
  const input = chip?.querySelector<HTMLInputElement>('input[type="date"]');
  if (input && 'showPicker' in input) { ev.preventDefault(); try { input.showPicker(); } catch { input.focus(); } }
});

document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && S.sheet) { S.sheet = null; render(); } });
window.addEventListener('popstate', () => { S.tab = tabFromPath(); render(); });
window.addEventListener('online', render);
window.addEventListener('offline', render);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.installEvent = e; render(); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
// "This month" rolls over at midnight Central even if the app stays open.
setInterval(() => { if (S.phase === 'ready' && !S.sheet) render(); }, 60_000);

// ---------- boot ----------

async function onUser(u: User | null) {
  S.user = u;
  unsub?.(); unsub = null;
  unsubNtfy?.(); unsubNtfy = null; S.ntfy = null;
  if (!u) { S.phase = S.phase === 'denied' ? 'denied' : 'signedOut'; S.data = null; render(); return; }
  S.phase = 'joining'; render();
  try {
    await joinPlan();
  } catch (e: any) {
    const denied = e?.code === 'functions/permission-denied';
    // Offline on a phone that already joined: carry on with cached data.
    if (denied) {
      S.phase = 'denied'; S.error = e.message; await signOutUser(); render(); return;
    }
    console.warn('join failed, continuing with cached data', e);
  }
  S.phase = 'ready';
  unsub = subscribe((d) => { S.data = d; render(); });
  unsubNtfy = watchNtfy(u.uid, (n) => { S.ntfy = n; render(); });
  S.push = await pushStatus();
  render();
}

applyTheme();
render();
registerServiceWorker();
listenForeground((t) => flash(t));
watchAuth(onUser);
