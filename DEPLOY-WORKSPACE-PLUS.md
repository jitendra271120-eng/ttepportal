# TTEP Workspace Plus — installation and acceptance guide

This is the full updated web/backend project, based on `TTEP-Cascading-Dropdowns-Full-Source.zip`. Existing native Android sources are unchanged. The new feature code is in `src/WorkspacePlus.jsx`, `src/workspacePlus.css`, `src/marksExport.js`, `src/admin.jsx`, `src/App.jsx`, `src/notifications.jsx`, `src/style.css` and `functions/index.js`. The previous academic filters, exams, results, attendance, reattempts and anti-cheating logic are retained.

## 1. Local setup

Back up your current project and Firestore data before deploying. Copy the contents of the ZIP's `TTEP` directory over your existing TTEP working directory, not over unrelated projects. Keep `.git` and your local `.env` with Firebase web configuration. Do not commit secret keys or `.env` files. Use Node 22 and a current Firebase CLI.

```powershell
npm ci
npm run test:regression
npm run build
firebase use universal-9b6da
```

The delivered source passed 60 regression/mock tests and JS/JSX parsing. Production Vite bundling, live Firebase rules/emulator validation, device downloads and Brevo delivery were NOT verified here; the available dependency archive was Windows-specific and the registry was unreachable. Complete the build and acceptance checklist locally before rolling out.

## 2. Firebase Storage for notes and app packages

Enable Cloud Storage in Firebase if it is not already enabled. The existing Blaze project may incur storage/download and functions charges. Confirm the actual bucket in Firebase Console -> Storage, and ensure `VITE_FIREBASE_STORAGE_BUCKET` in the root `.env` points to it. Set `TTEP_STORAGE_BUCKET` in the backend environment if the default bucket differs.

The included `storage.rules` is a TTEP-only example with the necessary `ttep_uploads/{owner}/{postId}/file` match and helper functions. **This is a shared Firebase project. Merge those helpers and the match into the existing Storage Rules, retaining unrelated app rules. Do not overwrite the shared rules with the standalone example.** Audit any broad wildcard allow that also matches `ttep_uploads`; an overlapping permissive allow bypasses the restrictive rule. Firebase may prompt to enable the permissions for Storage Rules to read Firestore. Accept that permission for the intended project. The backend runtime service account also needs permission to read object metadata.

Similarly, merge the TTEP-only `firestore.rules` into your existing Firestore rules. The own-user read must remain available for first-login password handling; all writes and other TTEP data are intended to be private to the callable backend. Check there are no permissive overlapping wildcards. Apply the new Firestore index for `ttep_email_outbox` (`status` ascending, `nextAt` ascending) in the console; the existing index file contains it plus the existing exam-attempt index and optional index exemptions. Do not replace other apps' index configurations. If your checked-in config already contains all shared rules and indexes, merge the TTEP additions into those files and deploy only after review. Otherwise use the Firebase console to merge/publish rules and add the index. Wait until the new index is enabled.

For authenticated browser Blob downloads, set bucket CORS. The included `storage-cors.json` permits GET/HEAD from the existing Vercel portal and Vite localhost origins; add your own approved origin(s) before applying. This command replaces the bucket CORS configuration, so first merge it with any existing entries used by other apps. Google Cloud CLI must be installed and authenticated:

```powershell
gcloud storage buckets update gs://YOUR_ACTUAL_BUCKET --cors-file=storage-cors.json
```

The provided storage authorization is based on the user profile and published resource document. Direct Firebase SDK uploads are limited to the specific server-created draft path, 20 MB per learning attachment or 150 MB per app package, with allowed extensions and MIME metadata. MIME/extension checks do not scan file contents for malware. Super Admin should publish trusted signed APKs only. Browser downloads use authenticated Storage reads (not persistent public download links), require CORS, and use memory proportional to the file size. Any recipient who downloads a file can share its contents outside TTEP.

## 3. Activate email alerts (required for live delivery)

The updated source queues one private email per recipient for new accounts, academic posts, published marks and existing Send Notifications announcements. Optional app-release announcements can also be queued. No temporary password, individual marks, private attachment links or recipient lists appear in the email. A scheduled worker processes pending jobs every five minutes, uses retries, and marks jobs as sent when the provider accepts them; actual inbox delivery is not guaranteed. The worker may occasionally retry a message if the provider accepted it but the status write failed.

Use a Brevo transactional email account and verify your sender/domain. Create a transactional API key in Brevo and enter it into Secret Manager through the terminal (do not paste it into frontend source or Git):

```powershell
firebase functions:secrets:set TTEP_BREVO_API_KEY --project universal-9b6da
```

Create or edit `functions/.env.universal-9b6da` locally. Set the verified sender and optionally the actual Storage bucket (replace example values):

```dotenv
TTEP_EMAIL_FROM=your-verified-sender@example.com
TTEP_STORAGE_BUCKET=YOUR_ACTUAL_BUCKET
```

If `TTEP_STORAGE_BUCKET` is omitted, the Admin SDK default bucket is used. The Brevo API secret must be set with the command above, not in `.env`. The `.env` file is ignored by Git. Deploy the `ttep` codebase after completing the secret and sender setup. The Super Admin -> Email Alerts screen displays the last 200 jobs and lets an administrator retry failed messages. `sent` means provider acceptance, not inbox receipt. Check Brevo logs for actual delivery, quota, spam and domain issues. Without the secret, sender and index setup, email is only queued, not delivered. Scheduled Functions and Brevo usage may incur costs.

## 4. Deploy the TTEP backend and web app

The original `firebase.json` uses the named functions codebase `ttep`. After the rule/index and secret preparation, run:

```powershell
firebase deploy --only "functions:ttep"
```

This includes the existing callable and scheduled exam finalizer plus `ttepDeliverEmail`. Do not use a broad deploy to the shared project. Confirm the deployment succeeds before exposing the updated frontend.

```powershell
git status
git add src functions/index.js functions/.env.example firebase.json firestore.rules firestore.indexes.json storage.rules storage-cors.json tests DEPLOY-WORKSPACE-PLUS.md
git diff --cached --stat
git commit -m "Add TTEP password setup, academic resources, marks and app releases"
git push origin main
```

Review staged changes so no secrets or unrelated shared-project rules are committed. If you merged shared rules outside the repository, keep the appropriate project-specific files and commit only intended updates. Confirm Vercel build/deployment. The remote Android shell can display web changes, but native upload/download, notifications and mobile UX are deliberately not verified or changed in this release.

## 5. Workflows

- **First-login password:** New faculty/student registrations, including Excel-imported students, have `mustChangePassword: true`. The login gate is enforced in the TTEP backend as well as the UI. Reauthenticate using the temporary password, choose a new password (8–128 characters), and sign in again. The password is updated in Firebase Authentication, not stored in Firestore. Existing accounts lack historical first-login information and are not automatically forced; Super Admin can use `Require password change` for an existing account, with active-exam protection. Changing a password affects the same shared Firebase Auth account in other applications.
- **Academic Posts (faculty):** Choose type, department, optional course, semester, year and session, add title/details/HTTPS link and/or a permitted file. Notes require a file/link. Publication snapshots the audience; current college/department/semester must still match when a student reads. Department/semester-only targeting includes all eligible current students; if course/session/year is selected, only students assigned to matching published faculty exams are included. A selection with no eligible audience is rejected; use branch/semester-only targeting for materials intended before an exam is assigned. To add newly eligible students, hide and republish. Existing posts can be hidden; uploaded file objects are immutable, so create a fresh post for a replacement file. Hidden/draft files stay in Storage and may incur cost. Failed uploads leave a draft and can be resumed from Upload/Publish. Faculty manage their own posts, not other faculty's posts.
- **Notes & Opportunities (student):** Students see only currently published posts addressed to them. Links open in another browser tab; HTTPS validation does not guarantee external site safety.
- **Student Marks (faculty):** Select department -> course -> semester -> academic year -> examination session, then subject and assessment. Download the roster Excel template; columns `rollNumber`, `name`, `marksObtained`. Preserve roll numbers as text. Fill marks; blank cells are ungraded, zero is valid. The selected maximum applies to all rows of that assessment. The backend verifies all provided roll numbers, cohort scope, duplicates and bounds. Up to 2,000 rows per import, with a Firestore document size guard. Replacing an assessment explicitly overwrites its entire sheet. Publish to expose marks to the respective students and queue email. Download All Marks exports all current cohort students plus historically recorded students from the selected scope, every assessment (draft/published labeled), separate score/max columns, and weighted totals/percentages for recorded marks only. Missing marks remain blank. The existing schema does not map individual students to faculty-created courses or academic years; the roster is department/semester based, and course/session/year label the assessment.
- **Student Performance:** Faculty can select a student within assigned departments and see their own online-exam results and imported marks. Students see their own published online-exam results and published imported marks, never another student's entries. Pie chart is assessment pass/fail distribution; bars show individual percentages. Negative online exam percentages are shown numerically but their bar is clamped at zero. Original exam result pages remain intact.
- **App Releases / Download App:** Super Admin alone creates Android APK or iOS IPA/authorized HTTPS installation-link releases, with version and details. Faculty/student Download App page shows only published releases; hide outdated releases. iOS IPA download does not itself install on arbitrary iPhones; use Apple-approved App Store/TestFlight or managed/ad hoc distribution and proper signing. APK must be signed and from a trusted build. The app download menu is visible even when empty, but no download button appears until publication.
- **Bulk user deletion:** Super Admin can select rows or all records matching external filters across pages separately on Manage Faculty and Manage Students, then explicitly confirm `DELETE N` and acknowledge shared Auth deletion. The table's internal text search does not change the external-filter select-all scope; inspect the confirmation list before committing. No Super Admin deletion is provided. The original student deletion flow is reused and faculty deletion blocks active/upcoming published exams and pending reattempts. Historical exam attempts, marks and results remain. Deleting faculty removes their sign-in and therefore their ability to manage historical owned records. Do not delete faculty until they have completed publication/administrative duties. Partial deletion is shown per account; failed accounts may be retried. There is no bulk undo, and it affects other apps using those same Auth identities.
- **Poppins:** UI uses Poppins through Google Fonts with system fallback if the font service is blocked/offline. This does not change native Android fonts or the existing PDF export font.

## 6. Acceptance checklist (use a test college/accounts)

1. Test new student and faculty login; confirm old temporary password no longer works and new password does. Confirm existing users without flag still work.
2. With separate faculty and student logins, post a PDF to one branch/semester and another link to a specific assigned session. Verify authorized student sees/downloads it; other branch/session or foreign college cannot list/read it. Hide and confirm it disappears. Test no-file draft and failed upload recovery.
3. Create/import two assessments for a scope with marks 0, partial, maximum, and blank; reject duplicate rolls, out-of-range marks and another branch's roll. Export marks and open in Excel. Verify student sees only own published marks. Verify exam result export, attendance, edit and reattempt still work.
4. Upload a small signed test APK through Super Admin, then publish. Verify faculty/student see the Download App menu and can download the published file, not a draft. Confirm faculty cannot create app releases. Hide the test release. Test the optional iOS installation URL separately.
5. Send a test announcement and publish test notes and marks; check Email Alerts, function logs and actual recipient inboxes. Check existing FCM notifications separately. Ensure recipients do not see other students' addresses.
6. On sacrificial test accounts only, test selected/all matching deletion, active-exam block, individual failures and Auth cleanup. Never use real student accounts for first deletion test.
7. Verify Chrome desktop/mobile responsive layout, Poppins loaded when online, old exam flows, and shared project access for other apps. Confirm native mobile app behavior in a separate release.
