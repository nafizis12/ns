# NS PRIME — secure Firebase starter

This is a secure rebuild of the supplied one-file prototype. It deliberately moves financial decisions from the browser to callable Cloud Functions and blocks browser writes to sensitive Firestore documents.

## Included

- Responsive Bangla user dashboard, auth, wallet saving, tasks, task proof, support and referral sharing.
- A separate `/admin.html` console for protected task creation, task review and payout recording.
- Firebase Auth client.
- Callable backend functions for account setup, wallet saving, coin conversion, task submission/review, withdrawal requests and payout recording.
- Strict Firestore rules, public/private profile separation and indexes.
- Server-side transactions, duplicate submission protection, audit entries and App Check enforcement.

## Before deployment

1. Create a Firebase project. Enable Authentication providers, Firestore, Functions, Hosting and App Check.
2. Replace `YOUR_FIREBASE_PROJECT_ID` in `.firebaserc` and the public Firebase web config in `public/app.js`.
3. Run `npm install`, then `npm --prefix functions install`.
4. Set an admin custom claim with a trusted one-off admin script/CLI: `admin: true`. Never expose that action in the web app.
5. Create task documents from a protected admin tool. Task schema: `{title, description, rewardCoins, active, createdAt}`.
6. Deploy with `npx firebase deploy`.

## Payment operation

`recordPayout` is intentionally an admin-only finalization step. A real bKash merchant integration needs your merchant account, approved API flow, webhook signature validation, reconciliation and legal review. Keep provider secrets in Google Secret Manager, never in HTML, Firestore, or client JavaScript.

## Important operating rules

- Do not relax `firestore.rules` to make a broken client query work.
- Do not let clients write balance, coins, withdrawal, submissions or public profile documents.
- Use a separate protected admin application and log every approval/payout.
- Before accepting real money, complete security testing, provider onboarding, privacy/terms review and fraud procedures.
