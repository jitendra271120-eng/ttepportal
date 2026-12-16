# TTEP 3.0 — Learning Hub (no AI)

Base: TTEP-Profile-Full-Source.zip. The update is additive; the existing official examination workflow, batch marks, profiles, academic posts, downloads, email worker and native Android source remain. React, Firebase callable and Capacitor HashRouter are reused. There are no new packages, AI integrations, external code judges or API secrets. Existing Firebase and optional Brevo configuration remain necessary for existing features.

## What is included

- Student dashboard retains assigned exams and adds published performance, learning points, levels, streaks and navigation to learning modules.
- Faculty dashboard retains existing actions and adds own-subject exam averages, uploaded assessment count, published learning tasks, completions and pending code reviews. These insights use the existing bounded reads (up to 2,000 records per source).
- Practice Arena: ten starter MCQs across computer science and mathematics; faculty can create new four-option questions with explanations, draft/hide/publish them for a department and semester. Practice content is separate from official question banks. Students can filter and search, receive server-checked feedback, and retry up to 20 attempts per challenge. Correct answers/explanations are not returned before a successful attempt. Daily pick rotates over the starter library on IST days; it is not a new unique question every day.
- Coding Arena: eight starter output-prediction MCQs across C, Java, Python and JavaScript. Faculty can also create output questions or code-writing challenges (instructions, starter code, rubric). Students submit source as text. The owning faculty reviews the submission and accepts it or requests revision. Code is NEVER executed; no compiler, test runner, AI or external service is included. A correct answer or accepted submission earns points once.
- Achievements: practice 10 XP, coding 20 XP, level increases every 100 XP. One reward per challenge, streak uses IST calendar days. Badges derive from completion and published assessment records. Gamification never changes official marks. No public leaderboard or comparative disclosure of student records.
- Private Skill Passport: personal profile information plus earned platform badges, points and completed challenges. PDF export reuses existing jsPDF exporter. Personal qualifications, skills, certificates, projects and training are self-reported, not formally verified. No public profile link, QR verification or automatic institutional credential. Profile edits remain in My Profile. Phone and photo are not exported.
- Super Admin Control Centre: global operational statistics, college/department filtered table and published online result averages. Email 'sent' means provider acceptance, not confirmed inbox delivery. Faculty counts per branch may overlap. Counts sample up to 2,000 records per collection and explicitly warn if a collection is capped; not a scalable reporting warehouse. Avoid frequent refresh on large datasets.

## Data and access

New collections created on first use: `ttep_learning_challenges`, `ttep_learning_attempts`. The browser accesses them only via `ttepApi`; no direct client reads/writes are required. Verify the **existing shared project rules** do not have a broad allow that would expose these collections, official question banks or personal profiles. Do not overwrite unrelated app rules. Default single-field indexes are assumed. The active exam guard uses the existing studentUid/status query. No new composite index is intended; if Firestore reports a missing index, inspect the actual query error and create only the requested index.

Faculty-created challenge content is immutable to preserve the meaning of earned points; hide and replace incorrect questions. Scope matches college, department and semester because separate course/year enrollment is not recorded. Student submissions are private to the student and the owning faculty for the current assigned batch. The server refuses learning list/submission and passport calls while a student has an unexpired active exam. This does not prevent external resources or previously cached content. Faculty must never reuse unreleased official exam questions as practice content.

Deletion of a student also removes private learning receipts and source text. Existing official results and attempts remain. Faculty deletion hides their learning challenges, leaving already-earned student achievements intact.

## Deploy (PowerShell, existing Git-connected project)

1. Back up the project. Copy the update patch over the latest Profile project, or copy the full source into the existing Git-connected project. Keep `.git`, root `.env`, `functions/.env.universal-9b6da`, existing shared Firebase configuration and other local private files. Never copy `node_modules`/`dist` from another OS. If applying to a version older than Profile, use full source instead of the patch.
2. From the TTEP root:

```powershell
npm ci
cd functions
npm ci
cd ..
npm run test:regression
node --check functions/index.js
npm run build
```

3. Verify `.firebaserc`, project, and function codebase (`ttep`). Deploy outside active exams:

```powershell
firebase deploy --only "functions:ttep" --project universal-9b6da
firebase functions:list --project universal-9b6da
```

No new Firebase secret or gcloud installation is needed. Existing `TTEP_BREVO_API_KEY` must remain enabled because the existing scheduled email function still uses it. No new email events for practice/achievements are added; existing email features are unchanged.

4. Test locally with `npm run dev` and then commit to the existing GitHub repository:

```powershell
git status
git add src/App.jsx src/LearningHub.jsx src/learningHub.css functions/index.js tests/workspace-plus.mock.cjs tests/student-delete.mock.cjs DEPLOY-LEARNING-HUB.md
git diff --cached --stat
git commit -m "TTEP 3.0 learning hub without AI"
git push origin main
```

These stage commands assume the latest Profile version is already committed and the repo uses main. If it is not, review and stage any remaining earlier updates separately. Ensure no private .env, debug logs or credentials are staged. Vercel should build from the existing connected repository; verify environment variables and deployment. Do not run git init or force push if you already have a connected project. Native Android source is unchanged; test web first, rebuild/sync native later if necessary.

## Acceptance tests on a test batch (before use by real students)

- Faculty: publish one new practice MCQ to an assigned branch and semester, create one code-writing task, verify drafts are hidden, check the faculty dashboard and review queue.
- Student of that batch: see assigned and built-in learning content, submit a wrong answer then correct answer, verify XP once (repeat the correct action and refresh), submit source text, verify review state. Faculty requests revision and accepts corrected code. Verify 20 XP only after acceptance. Check another branch/semester does not see the custom task.
- Start an official test examination on a test student and verify that learning list/submission and passport API calls are blocked; submit exam and verify access returns. Check existing online exam and marks workflows.
- Update profile skills and download Skill Passport PDF. Verify correct name, roll number and badges; test file downloading on the target mobile app separately.
- Super Admin: inspect control centre, filter college and department; check aggregate counts and published-result average, confirm normal user management, app releases and email alerts still work.
- No new AI or third-party code execution API is used. Actual browser build, deployment and mobile behavior must be verified in your environment.

## Verification performed during preparation

74 existing and added automated Node tests passed (mock Firebase, not emulator/live). JavaScript/JSX syntax checks passed for all 17 frontend JS/JSX files and the backend. Seven frontend component render smoke checks passed using React from the supplied original dependency archive and stubbed API data. Full Vite production build could not be performed: no installed dependencies in the latest ZIP, the original dependency archive has Windows-only Rollup/esbuild binaries, and npm registry DNS lookup failed in the preparation environment. No live Firebase or Android verification was performed.
