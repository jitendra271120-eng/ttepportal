> **Latest update:** See [DEPLOY-CASCADING-UPDATE.md](DEPLOY-CASCADING-UPDATE.md) for dependent dropdowns, compatibility notes, test results and the correct `ttep` codebase deployment commands.

# TTEP — Techtrooper Exam Portal

**Integrated React + Firebase source release, v1.0.0.** Built for independent faculty examination workspaces, institutional super administration, and secure student MCQ attempts. Capacitor-ready. This is a source release requiring installation, Firebase setup, deployment, and acceptance testing; it is not a deployed or certified production service.

## 1. Start here (Windows / VS Code)

Install Node.js 22 LTS (or compatible newer LTS) and Git. Extract the ZIP, open the `TTEP` folder in VS Code and open its terminal. The `.env` file already contains the supplied Firebase web configuration for `universal-9b6da`. This is public client configuration, not a service-account credential. Do not commit private keys or service account JSON.

```powershell
npm install
npm --prefix functions install
npm test
npm run build
npm run dev
```

The development site usually runs at `http://localhost:5173`. Sign-in and data features require the setup in the next section. Do not use production student accounts while testing. `npm install` will generate lockfiles; commit those after verifying dependency versions. The delivery environment could not access npm, so no dependency install, Vite build, Firebase emulator integration, or live deployment was performed here.

## 2. Firebase setup — IMPORTANT for shared Firebase projects

Console: https://console.firebase.google.com/project/universal-9b6da/overview

1. Enable Authentication > Sign-in method > Email/Password. Add localhost if it is not an authorized domain. Later add your Vercel domain. TTEP uses email/password instead of Google OAuth because it is straightforward in Capacitor and institution-controlled.
2. Create Cloud Firestore in Native mode if it does not already exist. Use production mode. Billing must support Cloud Functions, Cloud Scheduler and usage. For Firebase Functions deployment, upgrade to Blaze if needed.
3. Install CLI: `npm install -g firebase-tools`, then `firebase login`, `firebase use universal-9b6da`.
4. **Inspect existing Firestore rules and indexes first.** This project uses only `ttep_` collections and a separate Functions codebase `ttep`. If this Firebase project is shared with existing apps, do NOT overwrite its rules or indexes with the packaged files. Merge the two TTEP read rules and the composite index with your existing configuration, preserving all existing apps' permissions. Existing broad wildcard allow rules must explicitly exclude every TTEP collection and subcollection; Firestore grants access if any matching rule allows it. A deny match cannot override an allow. If you cannot verify this, use a dedicated Firebase project instead. Update `.env`, `.env.example`, `.firebaserc`, the messaging service worker and bootstrap default for a new project. Do not run deployment commands until this is resolved.
5. For a **dedicated or safely merged project**, deploy:

```powershell
firebase deploy --only firestore:rules,firestore:indexes --project universal-9b6da
firebase deploy --only functions:ttep --project universal-9b6da
```

Review Firebase CLI output. Functions `ttepApi` and `ttepFinalizeExpired` use `asia-south1`. Firestore should preferably be geographically close. The existing Firestore location cannot be changed. The scheduled finalizer executes approximately once per minute; request-time deadline checks are immediate.

## 3. Create your first Super Admin

The public Firebase configuration cannot create privileged users. No default password is shipped.

1. Firebase Console > Authentication > Users > Add user. Enter your real admin email and strong password (or use your verified existing account).
2. Copy its **User UID**.
3. Firestore Database > Data > Start collection. Collection ID: `ttep_users`. Document ID: the copied Authentication UID. Set these fields exactly:

| Field | Type | Example |
|---|---|---|
| uid | string | the copied UID |
| name | string | Super Admin |
| email | string | the exact Auth email |
| role | string | superadmin |
| active | boolean | true |

Alternatively, for a trusted administrator using Application Default Credentials or a locally stored service account key, run `npm --prefix functions run bootstrap -- your-admin-email@example.com` after creating the Auth account. This is not a public callable. Never upload the service account to GitHub or Vercel.

4. Sign in to TTEP. Create a college, department and semester. Register one faculty and at least two students. Roll numbers are currently fixed at 13 digits and unique per college. Faculty and student accounts are created in Firebase Auth by the server; existing Auth emails are rejected rather than silently attaching the wrong account. Deactivation is TTEP-specific and does not revoke account access in your other apps. College/department and roll number are intentionally immutable after registration; student semester and section can be changed.
5. Share temporary credentials securely. Students/faculty can request a password reset on the login/profile pages. For institutional use, adopt a verified identity onboarding and credential-reset process.

## 4. Workflow

- **Super Admin:** college, department, semester, faculty and student registration, bulk Excel registration, active/inactive status, institutional announcements, audit logs. No question bank, exam creation, approval, or results access.
- **Faculty:** create own course → subject → exam session. Open Question Bank, select subject, manually add or import MCQs. Create an exam, choose question pool and eligible students, set schedule and security, save draft. Open Manage Exams and publish. Published papers are frozen snapshots. Faculty can monitor their own exams, extend an active attempt, force submit, or release a session lock; these actions are audited. Results are evaluated on the server and released manually after the exam has ended and attempts have been finalized. Answer-key visibility is separately controlled.
- **Student:** log in → Available Exams → read instructions and enter optional code → start. Respond, mark review, clear or navigate; each accepted response is saved server-side. Timer and warning count enforced at backend. Submit or wait for expiry. Published results and PDF report cards are available in My Results.
- **Notifications:** Super Admin or faculty chooses target audience, enters announcement and sends. An inbox snapshot immediately displays an in-app modal to online recipients; unread messages persist. All popups are queued on exam routes to avoid disturbance. To allow background push, each user must opt in from Notifications > Enable device notifications.

## 5. Web push setup

Firebase Console > Project settings > Cloud Messaging > Web Push certificates. Generate/copy public VAPID key into `.env` as `VITE_FIREBASE_VAPID_KEY` and rebuild. Verify the FCM API is enabled. Web push needs HTTPS (localhost is generally allowed) and supported browser/permission. iOS web push requires an eligible Home Screen web app. The public service worker uses the same web config supplied by you. Push payloads contain generic text, not exam details; open the authenticated inbox for the content. Read receipts are stored when the user marks a notice read, not on OS delivery. In-app messages work without push permission.

## 6. Deployment to GitHub / Vercel

After confirming Firebase rules and functions, verify `npm run build`. Then:

```powershell
git init
git add .
git commit -m "Initial TTEP application"
git branch -M main
git remote add origin https://github.com/YOUR_ACCOUNT/YOUR_REPO.git
git push -u origin main
```

Import the repository in Vercel. Select Vite; build `npm run build`, output `dist`. Set all `VITE_FIREBASE_*` values from `.env`, including VAPID key and region. Set `VITE_USE_EMULATORS=false`. Redeploy after env changes. `HashRouter` avoids refresh 404 issues and works in the Capacitor WebView. Keep the repository private if institutional code or data is involved. The `functions/` directory deploys separately to Firebase, not Vercel.

## 7. Mobile applications

Read `docs/MOBILE.md`. Capacitor configuration and platform APIs are included. Native projects, app signing, FCM native config files and verified APK/IPA builds require Android Studio and Xcode. No APK or IPA is included.

## 8. Excel format

Templates are generated directly in the appropriate UI (Manage Students / Question Bank). Student columns: `name,email,password,rollNumber,section`. Questions: `question,a,b,c,d,answer,getQuesDesc,unit,difficulty`. `answer` must be 0–3 or A–D. Selected subject is used for every row. Student import runs individually (max 500/file); question import uses batches of 100 (max 500/file). Partial imports are possible; verify the report before retrying. Avoid double-importing existing questions.

## 9. Validation and limitations

Read `docs/ACCEPTANCE-TESTS.md` and `docs/SECURITY.md` before using TTEP for a real exam. Eight engine unit tests passed in the delivery environment. All ten frontend JS/JSX files passed TypeScript transpilation syntax checks, and backend JS syntax passed Node checks. Dependency resolution, real Vite build, Firebase emulator tests, deployed functions, rules authorization and FCM delivery have NOT been verified. No live resources were created, changed or deployed.

Initial implementation uses bounded lists (up to 2,000 records per query), 400 assigned students and 400 bank questions per published exam, with at most 200 delivered questions; question paper size also has a storage limit. Large-college pagination, performance benchmarking, App Check, scheduled notifications, reattempt approval, robust retry/outbox, offline answer queue and per-exam native screen-capture toggling are follow-on production hardening work. Student answers require a live server acknowledgment; an offline student cannot save new answers, and the server timer continues. Manual unlock is available for active attempts; submitted attempts are immutable. Native spreadsheet/PDF exports should be tested with mobile file-sharing APIs before release.

## 10. Structure

- `src/` React screens, UI utilities, Firebase configuration, reports, push, secure exam logic.
- `functions/` authenticated callable API, server scoring engine, scheduled expiration, admin bootstrap.
- `firestore.rules` client read allowlist; private TTEP examination data is accessible only to authorized backend.
- `firestore.indexes.json` required scheduled-finalization index.
- `public/` logo, manifest, FCM worker.
- `capacitor.config.json` native project identity and web directory.
- `scripts/android-secure.mjs` optional native Android screenshot restriction patch.
- `tests/` scoring and paper-generation tests.
#   t t e p p o r t a l 
 
 