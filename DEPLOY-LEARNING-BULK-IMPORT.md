# TTEP — Bulk Excel question import

Apply this update to the 500 Learning Questions release. All 500 built-in questions, challenge IDs, existing faculty questions and learning attempts are retained. No AI, new dependency, new secret or database migration is needed. The Android native project is unchanged.

## Deploy (Windows PowerShell, existing GitHub-connected project root)

1. Copy the patch contents into the project, not into a new folder. Preserve `.git`, `.env` and `functions/.env.universal-9b6da`.
2. `npm ci` (if dependencies are missing).
3. `npm run test:regression`
4. `node --check functions/index.js`
5. `npm run build`
6. Deploy the existing named Firebase codebase: `firebase deploy --only "functions:ttep" --project universal-9b6da` (existing Brevo secret and sender config still required).
7. `git status`
8. `git add functions/index.js src/LearningHub.jsx src/LearningBulkImport.jsx src/learningImport.js src/learningHub.css public/templates tests/learning-import.test.cjs tests/workspace-plus.mock.cjs DEPLOY-LEARNING-BULK-IMPORT.md`
9. `git diff --cached --stat`
10. `git commit -m "Add bulk Excel import for learning arenas"`
11. `git push origin main`
12. Verify Vercel deployment; refresh browser. No Firestore/Storage rule changes are needed if current TTEP collections are already protected.

## Faculty workflow

Open Practice Arena or Coding Arena. Click Excel template to download the appropriate `.xlsx` file. Fill the first sheet (Questions) from row 2. Examples and Instructions sheets are reference only. In Bulk import Excel select the assigned department and semester, select the file, check the preview, choose Publish (default) or draft, and import.

Practice header (exact order): `title,topic,question,a,b,c,d,answer,getQuesDesc`.

Coding header (exact order): `mode,title,topic,question,a,b,c,d,answer,getQuesDesc,starter,rubric`.

Objective answer indexes: 0=A, 1=B, 2=C, 3=D. Four distinct nonempty options; explanation optional. Coding mode `objective` uses these same fields; leave starter/rubric blank. Coding mode `code` uses title, topic, question, optional starter and required rubric; leave option/answer/explanation columns blank. Code is manually reviewed, not executed. Use text or numeric cells only (no formulas, dates or links). Maximum 250 question rows, 5 MB workbook, 3 MB normalized content per request. All rows are validated before any writes. Error messages include Excel row numbers. The same normalized set for the same faculty/batch/arena cannot be reimported accidentally, even with reordered rows. A modified or partially overlapping file is a different import: review existing questions before using it. Change publication on existing records from the arena table.

## Verification

After deployment: import example rows into one test batch, ensure published rows appear in student arena under Faculty published, verify a different batch cannot see them, save a draft and publish it, submit objective and code-writing challenges, reimport the same file and check no duplicate records. Practice earns 10 XP; coding earns 20 XP on correct answer or acceptance. No reward changes to past records.

Automated validation uses mocked Firebase services and actual ExcelJS workbook parsing. Live deployment/browser verification is still required. Production Vite build was blocked by the original Windows dependency bundle missing Linux Rollup binaries in the development environment; run npm ci and npm run build on your machine.
