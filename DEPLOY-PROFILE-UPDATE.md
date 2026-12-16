# TTEP — Personal Profile Update

Based on TTEP-Batch-Marks-Full-Source.zip. Existing exam, marks, resource, email, app-release and Android native files are preserved. The profile editor is available to faculty, students and Super Admin via My Profile, the sidebar footer and header avatar.

## Update files
Copy the patch into your existing TTEP root, retaining your existing .git, .env, functions/.env.universal-9b6da and live configuration. Modified/new files:
- src/App.jsx
- src/ProfilePage.jsx
- src/profilePage.css
- functions/index.js
- tests/workspace-plus.mock.cjs
- tests/student-delete.mock.cjs
- DEPLOY-PROFILE-UPDATE.md

## Privacy and storage
Personal profiles are stored in `ttep_personal_profiles/{uid}` separately from institutional account records. The backend uses the authenticated UID, never a client-supplied target. Profile data is private to its owner through `myProfile` and `saveMyProfile`. Institutional name, email, role, college, department, semester, roll and section are not editable here. Professional designation is self-reported, not an authorization role. Personal information is not included in roster APIs. Password reset remains Firebase Auth's email flow. Initial-password gating is unchanged. Account deletion removes the personal profile, retaining historical exam records.

A browser canvas converts JPEG/PNG/WebP images up to 10 MiB to compressed JPEG thumbnails (maximum 320 pixels on the longest side in the UI, server limit 512 pixels and 90 KiB). Photos are stored in the private profile document, not Firebase Storage. The server checks format and size. No new bucket, CORS, indexes or email credentials are required. The supplied Firestore rules already default-deny direct access to this collection. On the shared live Firebase project, confirm no wildcard allow rule grants direct read/write access to `ttep_personal_profiles`; a deny rule cannot override a broader allow. Do not deploy the standalone shared-project rules file indiscriminately.

## PowerShell deployment
Run from the existing project root:

```powershell
npm run test:regression
node --check functions/index.js
npm run build
firebase deploy --only "functions:ttep" --project universal-9b6da
```

After success, stage the exact files (no secrets):

```powershell
git status
git add src/App.jsx src/ProfilePage.jsx src/profilePage.css functions/index.js tests/workspace-plus.mock.cjs tests/student-delete.mock.cjs DEPLOY-PROFILE-UPDATE.md
git diff --cached --stat
git commit -m "Add private self-service user profiles"
git push origin main
```

The functions codebase includes the existing email worker; keep the configured Brevo secret and verified sender settings. Deploy outside active examinations. Existing Vercel integration will rebuild when the production branch is pushed. If using a freshly extracted full source instead of the patch, run `npm ci` in the root and `functions` first, and restore your existing local configuration.

## Verification
- Sign in with an existing faculty test account, open My Profile and save bio, qualifications and research interests.
- Choose a JPEG or PNG photo; save and verify header/sidebar avatar and refresh persistence. Remove it and save again.
- Check student-specific career goal, projects and training fields. Official roll, semester and department remain read-only.
- Sign in with another account; no other user's personal fields should appear.
- Test a stale edit in two tabs; reload before retrying.
- Test on a narrow browser window. Verify first-password-change flow and batch marks still work.
- Check live Firestore rules deny direct client reads/writes of the personal collection.

67 automated tests (including mocked callable authorization) passed in the development environment; JSX syntax diagnostics were zero. The Vite production build could not run because dependencies were not installed here (`vite: not found`). Live browser, Firebase and mobile tests remain pending. Android native source was not changed.
