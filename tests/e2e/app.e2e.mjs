// End-to-end run against the Firebase emulators and the Vite dev server.
// Usage: npm run e2e  (starts both), or BASE_URL=http://localhost:5173 node tests/e2e/app.e2e.mjs
import { createRequire } from 'node:module';
const { chromium, devices } = createRequire(import.meta.url)('playwright');
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE_URL || 'http://localhost:5173';
const SHOTS = process.env.SHOTS_DIR || 'test-results';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch();
const log = (m) => console.log('•', m);

async function person(device, email, name, colorScheme = 'light') {
  const ctx = await browser.newContext({ ...devices[device], colorScheme, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error(`[${name}] page error:`, e.message));
  await page.goto(BASE);
  await page.waitForFunction(() => typeof window.__signInAs === 'function');
  await page.evaluate(([e, n]) => window.__signInAs(e, n), [email, name]);
  return page;
}

async function typeAmount(page, digits) {
  for (const ch of digits) await page.getByRole('button', { name: ch === '.' ? 'Decimal point' : ch, exact: true }).click();
}

const text = (page, sel) => page.locator(sel).first().innerText();

// Start from an empty emulator so runs don't see each other's data.
const PROJECT = 'demo-payback';
await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });

try {
  // Stranger is turned away.
  const stranger = await person('Pixel 7', 'nobody@example.com', 'Nobody');
  await stranger.getByText('not part of this plan').waitFor();
  log('stranger denied');
  await stranger.context().close();

  // Lender signs in first and sets up the loan.
  const lender = await person('Galaxy S9+', 'lender@example.com', 'Alex Lender');
  await lender.getByText('Still owed').waitFor();
  await lender.getByRole('button', { name: 'Add entry' }).click();
  await lender.getByRole('button', { name: 'Money lent', exact: true }).click();
  await typeAmount(lender, '4000');
  await lender.getByRole('button', { name: 'Add money lent' }).last().click();
  await lender.getByText('Money lent logged · $4,000.00').waitFor();
  await lender.locator('.balance', { hasText: '$4,000.00' }).waitFor();
  log('lender added $4,000');

  // Payoff date from the Schedule tab.
  await lender.getByRole('button', { name: 'Schedule' }).click();
  await lender.getByRole('button', { name: /Change/ }).click();
  await lender.selectOption('#payMonth', '06');
  await lender.selectOption('#payYear', '2027');
  await lender.getByRole('button', { name: 'Save' }).click();
  await lender.getByText('Paid off by').first().waitFor();
  await lender.locator('.payoff b', { hasText: 'June 2027' }).waitFor();
  log('payoff set to June 2027');
  await lender.getByRole('button', { name: 'Settings' }).click();
  await lender.getByText('When she logs a payment').waitFor();
  log('settings copy before she joins');
  // iPhones use normal notifications, so they never see the ntfy option.
  const iphone = await person('iPhone 14', 'borrower@example.com', 'Sam Borrower');
  await iphone.getByRole('button', { name: 'Settings' }).click();
  await iphone.getByText('Month-end reminder').waitFor();
  assert.equal(await iphone.getByText('Use the ntfy app instead').count(), 0, 'no ntfy option on iPhone');
  await iphone.context().close();
  log('iPhone has no ntfy option');

  // Borrower joins on Android in dark mode and sees it live.
  const borrower = await person('Pixel 7', 'borrower@example.com', 'Sam Borrower', 'dark');
  await borrower.locator('.balance', { hasText: '$4,000.00' }).waitFor();
  await borrower.getByText('Your goal this month').waitFor();
  await borrower.getByText("You've paid").waitFor();
  log('borrower sees the plan');

  // Borrower logs a payment with a note; lender sees it without reloading.
  await borrower.getByRole('button', { name: 'Add entry' }).click();
  await typeAmount(borrower, '150');
  await borrower.getByRole('button', { name: /Add note/ }).click();
  await borrower.fill('#entryNote', 'Venmo');
  await borrower.getByRole('button', { name: 'Log payment' }).click();
  await borrower.locator('.balance', { hasText: '$3,850.00' }).waitFor();
  await lender.getByRole('button', { name: 'Home' }).click();
  await lender.locator('.balance', { hasText: '$3,850.00' }).waitFor();
  await lender.getByText('Sam has paid').waitFor();
  await lender.getByText(/Venmo · by Sam/).waitFor();
  log('payment synced live to the lender');

  // Lender edits the payment to $175.
  await lender.getByRole('button', { name: /Edit Payment of −\$150.00/ }).click();
  for (let i = 0; i < 3; i++) await lender.getByRole('button', { name: 'Delete digit' }).click();
  await typeAmount(lender, '175');
  await lender.getByRole('button', { name: 'Save changes' }).click();
  await borrower.locator('.balance', { hasText: '$3,825.00' }).waitFor();
  log('edit synced: $150 → $175');

  // Borrower deletes it, then restores it from Activity.
  await borrower.getByRole('button', { name: /Edit Payment of −\$175.00/ }).click();
  await borrower.getByRole('button', { name: 'Delete entry' }).click();
  await borrower.locator('.balance', { hasText: '$4,000.00' }).waitFor();
  await borrower.getByRole('button', { name: 'Activity' }).click();
  await borrower.getByText('deleted a payment').waitFor({ timeout: 15000 });
  await borrower.getByText('edited a payment').waitFor();
  await borrower.getByText('moved the payoff date').waitFor();
  await borrower.screenshot({ path: `${SHOTS}/activity-dark.png` });
  await borrower.getByRole('button', { name: 'Restore' }).click();
  await borrower.getByText('Restored').waitFor({ timeout: 15000 });
  await lender.locator('.balance', { hasText: '$3,825.00' }).waitFor();
  log('delete + restore with change log');

  // Screenshots for a visual check.
  await lender.getByRole('button', { name: 'Home' }).click();
  await lender.screenshot({ path: `${SHOTS}/home-lender.png` });
  await borrower.getByRole('button', { name: 'Home' }).click();
  await borrower.screenshot({ path: `${SHOTS}/home-borrower-dark.png` });
  await lender.getByRole('button', { name: 'Schedule' }).click();
  await lender.screenshot({ path: `${SHOTS}/schedule.png` });
  await lender.getByRole('button', { name: 'Settings' }).click();
  await lender.getByText('When Sam logs a payment').waitFor();
  await lender.screenshot({ path: `${SHOTS}/settings.png` });
  // ntfy alerts: set up from the fallback row, then the main switch controls them.
  await lender.getByRole('button', { name: 'Set up' }).click();
  await lender.getByText('Connect the ntfy app').waitFor();
  const deep = await lender.getByRole('link', { name: 'Open in ntfy' }).getAttribute('href');
  assert.match(deep, /^ntfy:\/\/ntfy\.sh\/payback-[a-z0-9]{16}$/);
  await lender.getByRole('switch', { name: 'Show amounts and names in ntfy alerts' }).click();
  await lender.getByText('Sam logged $150.00').waitFor();
  await lender.waitForTimeout(2000); // let the save reach the server before reloading
  await lender.reload();
  await lender.getByText('On, through the ntfy app').waitFor();
  await lender.getByText('Not getting alerts?').waitFor();
  assert.equal(await lender.locator('a[href^="ntfy://"]').getAttribute('href'), deep, 'ntfy channel survives a reload');
  assert.equal(await lender.getByRole('switch', { name: 'Show amounts and names in ntfy alerts' }).getAttribute('aria-checked'), 'true');
  await lender.getByRole('button', { name: 'Send' }).click();
  await lender.getByText('Test notification sent').waitFor();
  await lender.screenshot({ path: `${SHOTS}/settings-ntfy.png`, fullPage: true });
  await lender.getByRole('switch', { name: 'When Sam logs a payment' }).click();
  await lender.locator('.set-row', { hasText: 'When Sam logs a payment' }).getByText('Off', { exact: true }).waitFor();
  await lender.getByRole('switch', { name: 'When Sam logs a payment' }).click();
  await lender.getByText('On, through the ntfy app').waitFor();
  assert.equal(await lender.locator('a[href^="ntfy://"]').getAttribute('href'), deep, 'same channel after off and on');
  log('ntfy channel set up, saved and test sent');
  await lender.getByRole('button', { name: 'Home' }).click();
  await lender.getByRole('button', { name: 'Add entry' }).click();
  await typeAmount(lender, '92.5');
  await lender.waitForTimeout(400);
  await lender.screenshot({ path: `${SHOTS}/add-sheet.png` });

  // No horizontal scroll at phone width.
  const overflow = await lender.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'page scrolls sideways');
  log('screenshots saved, no sideways scroll');
  console.log('\nE2E PASSED');
} catch (e) {
  console.error('\nE2E FAILED:', e.message);
  for (const [i, p] of browser.contexts().flatMap((c) => c.pages()).entries()) await p.screenshot({ path: `${SHOTS}/fail-${i}.png` }).catch(() => null);
  process.exitCode = 1;
} finally {
  await browser.close();
}
