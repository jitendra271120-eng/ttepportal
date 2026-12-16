# TTEP 3.0 – Expanded Learning Library

Based on TTEP-3.0-Learning-Hub-Full-Source.zip. The library contains 250 built-in Practice Arena MCQs and 250 built-in Coding Arena objective puzzles (500 total). Includes 18 original questions with unchanged IDs and answer indices, plus 482 new questions. Faculty-created challenges are additional; they are not included in the 250-per-arena limits. Topics include C, C++, Java, Python, JavaScript, TypeScript, React, Node.js, Express, MongoDB, SQL, DBMS, PHP, MySQLi, HTML/CSS, DSA and MERN integration. The original miscellaneous topics remain available.

Built-in questions live in `functions/index.js` (`learningBuiltins`). Answer indexes and feedback stay on the backend until the existing grading flow returns feedback. Built-ins are global, while faculty-published challenges remain visible only to eligible students of the configured college, department and semester. The faculty challenge form defaults to published but can be unchecked to save a draft. Student lists show faculty challenges first, with source/topic/progress/search filters and 24 items per page. The daily pick still rotates across built-ins. Existing completion IDs, points, attempts, and faculty challenges are preserved. All built-in challenges are objective; faculty may still create manually reviewed code-writing challenges. No student code is executed by the portal. No AI or compiler API, additional dependencies, database seeding, or new rules are needed for this update. Existing secure rules and configuration must remain in place.

## Update an existing Git-connected project

1. Back up the existing project and copy the patch files into the current root (do not create a nested TTEP folder). Keep `.git`, `.env`, and `functions/.env.universal-9b6da` intact. The full-source archive is also available if needed. Do not overwrite custom local changes without reviewing the diff.
2. Run `npm ci` only if dependencies are missing or outdated. Run the following from the project root, stopping if a check fails:

```powershell
npm run test:regression
node --check functions/index.js
npm run build
firebase deploy --only "functions:ttep:ttepApi" --project universal-9b6da
```

Only `ttepApi` changed. If the CLI does not match this function selector, inspect `firebase.json` and use the existing named codebase command `firebase deploy --only "functions:ttep" --project universal-9b6da`. The full-codebase deployment requires the already-configured Brevo secret. Avoid deployment during active examinations.

```powershell
git status
git add functions/index.js src/LearningHub.jsx src/learningHub.css tests/learning-library.test.cjs tests/workspace-plus.mock.cjs DEPLOY-500-LEARNING-QUESTIONS.md
git diff --cached --stat
git commit -m "Expand learning arenas to 500 questions and improve student filters"
git push origin main
```

Check Vercel deployment and hard refresh the portal. Use a test student to verify both arena counts, topic/source filters, points, existing completion history, new faculty question visibility for its target batch, and hidden drafts. Test faculty coding submissions and reviews with a test account. Do not modify the Android native source for this release.

## Verification

78 automated tests pass, including exact counts, stable legacy IDs/answers, option consistency, no answer-key leakage, new grading, reward deduplication and faculty publication/scope. Separately, 104 new executable snippets were run locally and compared to their stored outputs. Scenario and framework questions are authored from standard semantics, not runtime-integrated tests. Backend syntax and frontend JSX transpilation passed. Vite production build and live Firebase/browser deployment were not executed in this environment because project dependencies are not installed. Verify locally before deployment.
