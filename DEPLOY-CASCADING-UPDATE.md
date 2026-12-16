# TTEP — dependent academic dropdowns update

This is the web source updated from the supplied TTEP(1).zip. Native Android source was not changed. No database migration or destructive operation is performed.

## Copy into your existing Git repository

1. Back up your current repository and commit or stash unrelated changes.
2. Extract the ZIP. Copy the contents of its TTEP folder into the existing TTEP project folder (the folder containing firebase.json and package.json). Preserve your current `.git`, `.env`, Firebase configuration and any local Android credentials. These private/local files and generated dependency/build folders are intentionally excluded from this ZIP.
3. In PowerShell in the project root, run:

```powershell
npm ci
npm run test:regression
npm run build
node --check functions/index.js
```

If backend dependencies are missing, also run `npm ci --prefix functions`. The Firebase configuration in the provided project uses codebase `ttep`, source `functions`, region `asia-south1`. Confirm `firebase use` points to the intended project. Deploy only TTEP's codebase (not all shared-project functions):

```powershell
firebase deploy --only "functions:ttep"
```

Or target only the changed callable endpoints:

```powershell
firebase deploy --only "functions:ttep:ttepApi,functions:ttep:assignFacultyBranches"
```

No Firestore rules or indexes were changed. Do not deploy standalone Firestore rules to the shared Firebase project. No new dependency is required. The deployed backend must be updated before using the new web forms.

4. Review the staged files, then push (assuming your branch is main):

```powershell
git status
git add src functions/index.js tests package.json README.md DEPLOY-CASCADING-UPDATE.md
git diff --cached --stat
git commit -m "Add cascading academic filters and scoped exam sessions"
git push origin main
```

Verify Vercel's deployment, refresh the web app and sign in again. Do not commit `.env` or private credentials. The existing remote-URL Android shell may reflect web changes automatically, but a bundled app will need a later sync/rebuild; native downloads and mobile behavior are not changed or certified by this release.

## Data and UI behavior

- Departments are the existing branch master records. Faculty allocations continue to use departmentId (primary) and departmentIds (allotted). Super Admin can change additional assignments using the existing Assign Branches action, now routed through the configured ttepApi.
- Courses belong to departments; semesters belong to departments. The course filter in My Students narrows the department, not individual course enrollment, because the uploaded schema has no courseId on student accounts. Use Semester and Section to refine it. No student data is rewritten.
- My Courses, My Subjects and Exam Sessions have scope filters. Create forms start with the department, then course and semester when applicable. Exam sessions then select academic year and enter exam session name and description. New exam sessions store courseId and semesterId. Subject creation validates all selected scope fields.
- Old sessions are department-wide if they have no courseId/semesterId. They stay available in the unfiltered list, and can remain unlinked. If you choose to link one, the backend checks existing exam references. If its existing exams span different scopes, keep the old session and create a new one. No guessed links are inserted. Existing examination ownership, submissions and marks are retained. If a legacy course/subject was stored under inconsistent departments, review it in the portal before creating a new exam; no automatic migration is attempted.
- Question Bank includes department/course/semester filters and full labels (subject/quiz name, code, department, semester, course). Manage/Create Exam, Exam Attendance, Live Monitoring and Results use scoped filters; reports also offer matching subjects and exam sessions. Changing a parent clears downstream selection. Question/students selection resets when exam subject scope changes. Malpractice reports offer the same examination selector. Notification filters clear selected recipients on parent changes.
- Result Excel export has six columns (roll number as text, name, score, total, numeric percentage, pass/fail). PDF remains detailed. Exports are disabled without a loaded examination. Data requests are keyed to prevent stale results from an earlier selected exam appearing in a newly selected exam.
- Existing owner-only exam and historical record access is retained; assigning a branch does not expose another faculty member's private courses/exams. New academic operations and exam student selection are checked on the backend against assigned active departments.

## Verification and limitations

51 Node tests passed, including existing engine, exam edit, reattempt, deletion, user-filter and department tests plus new scope and backend tests. Older exam test fixtures were updated to include existing college/department fields. All source JavaScript/JSX parsed successfully; backend syntax check passed. Full Vite production build was not executed here because the uploaded dependencies are Windows-specific and the package registry was unreachable from this environment. Run the build on your computer before deployment. Mock tests do not verify live Firestore, Cloud Functions, browser behavior or Vercel configuration.

## Manual acceptance checks before real examinations

1. Assign two active departments to a faculty member. Verify that unassigned or other-college departments cannot be selected or accessed.
2. Create a course in each assigned department, a subject and a linked exam session. Verify mismatched course/semester requests are rejected. Check old sessions remain visible and old exams can be reviewed.
3. Open Question Bank; change branches and verify the selected subject clears and labels show the correct department/semester. Import a small set of MCQs into the intended subject.
4. Create an exam using matching branch/course/semester/subject/session. Check the student picker is limited to the subject's department and semester. Publish a disposable test exam and complete an attempt.
5. In My Students, change branches, courses, semesters and sections. Check only the intended group appears. In attendance and results, change parent selections and verify old exam data clears. Download Excel and inspect six columns and exact roll numbers. Confirm PDF exports work.
6. Verify the existing published-exam editor, answer release, reattempt, student deletion and notification workflow in a test environment. Do not test permanent deletion with a real student account.
