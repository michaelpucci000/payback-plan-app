# Payback Plan

A small installable web app for two people paying back a loan: what was lent, what has been paid back, and what is needed each month to finish by a payoff date. It replaces a Google Sheet plus Apps Script page.

- Works on Android and iPhone from the Home Screen (PWA), including offline.
- Firebase: Google sign-in for exactly two people, Firestore for data, Cloud Functions for the change log and push notifications.
- "This month" is always counted in US Central time, on both phones and on the server.

## Develop

Needs Node 22 and Java 21 (for the Firebase emulators). No Firebase project is needed for local work.

```bash
npm ci && npm ci --prefix functions
npm run dev:all      # emulators + app at http://localhost:5173
```

In the emulator, sign in with the account picker using `lender@example.com` or `borrower@example.com` (set in `functions/.env.demo-payback`).

## Test

```bash
npm test                    # payback math, CSV import/export
npm test --prefix functions # change-log and notification logic
npm run test:rules          # Firestore security rules (emulator)
npm run e2e                 # two phones end to end (emulators + Playwright)
```

## Layout

| Path | What |
| --- | --- |
| `shared/plan.ts` | Payback math shared by the app and functions (monthly goal, schedule, reminder day) |
| `src/` | The app: screens (`main.ts`), Firestore access (`store.ts`), push (`push.ts`), CSV (`csv.ts`) |
| `public/sw.js` | Service worker: offline shell and background notifications |
| `functions/src/` | `join`, `onEntryWrite`, `onPlanUpdate`, `monthEndReminder`, `sendTest` |
| `firestore.rules` | Only the two members can read or write. Entries are validated, never hard-deleted, and the change log is server-written only |

## First deploy

1. Create a Firebase project and upgrade it to the Blaze plan. Add a budget alert (for example $1) in Google Cloud Billing.
2. Authentication: enable the **Google** provider.
3. Project settings: add a **Web app**. Under Cloud Messaging, create a **Web Push certificate** (VAPID key).
4. Firestore: create the database (any US region).
5. Create a service account key with the Firebase Admin role (Project settings, Service accounts) for deploys.
6. In the GitHub repo, Settings, Secrets and variables, Actions:
   - Variable `FIREBASE_PROJECT_ID`: the project id.
   - Variable `FIREBASE_WEB_CONFIG`: the contents of `.env.production` (see `.env.production.example`). Use `<project>.firebaseapp.com` as the auth domain.
   - Secret `FIREBASE_SERVICE_ACCOUNT`: the service account JSON.
   - Secrets `LENDER_EMAIL` and `BORROWER_EMAIL`: the two Google accounts allowed in. They stay out of the code.
7. Push to `main`. The workflow tests, builds and deploys hosting, rules and functions.

Open the app at `https://<project>.firebaseapp.com` (not `web.app`, which redirects there, because Google sign-in on iPhone needs the same domain as Firebase Auth).

## Moving over from the Sheet

1. The lender signs in, then Settings, **Import from the old Sheet**, using a CSV download of the Sheet's `Entries` tab. Re-running skips rows already imported.
2. Set the payoff date on the Schedule tab and compare the totals with the old page.
3. Retire the old page by replacing `doGet` in `Code.gs`:

```js
function doGet() {
  return HtmlService.createHtmlOutput('<p style="font:16px system-ui;padding:24px">Payback Plan has moved to <a href="https://YOUR-PROJECT.firebaseapp.com">the new app</a>.</p>')
    .setTitle('Payback Plan has moved');
}
```

## Install on the phones

- Android: open the link, then the browser menu, **Install app** or **Add to Home screen**. Notifications need a browser with a working push service. If turning them on fails, Settings shows the step and error.
- iPhone (Safari or Chrome): open the link, Share, **Add to Home Screen**. iPhone only allows notifications for apps added this way.

Then Settings, turn on notifications, and use **Send a test notification**.
