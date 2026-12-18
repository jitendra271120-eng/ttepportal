# TTEP — Filtered student exports, mobile pastel cards, result publication status

Base: TTEP-Learning-Bulk-Import-Full-Source.zip. This patch is frontend-only; do not overwrite your backend, environment files, Firebase rules, Git history or native app.

## Changes
- Super Admin > Students and Faculty > My Students: Export Excel (N) in the table toolbar. Includes all loaded records matching the page filters and table search, not just the current 12-row page or selected checkboxes. Preserves 13-digit roll numbers as text, uses readable institutional names, and exports only official roster fields. Super Admin also includes College. No passwords or personal profile data.
- Mobile (up to 850px) light-mode metric, dashboard, resource, learning and exam-list cards use six rotating pastel backgrounds. Dark mode, desktop colors, examination-taking controls and main brand colors are unchanged. Mobile metric cards use two columns with wrapping labels.
- Faculty > Results & Analytics: reads existing `resultsPublished` and `answerKeyVisible` values from the authorized exams list. After a successful publish/hide call, reloads that list. Green published status remains on revisit; answer-key visibility is shown separately. Changing the checkbox permits updating publication. Hide results restores the hidden status. Existing release restrictions remain unchanged. Refreshing the results table also refreshes the publication status.

## Apply
Copy the patch files into the existing GitHub-connected TTEP project root. Preserve `.git`, `.env` and `functions/.env.universal-9b6da`.

```powershell
npm run test:regression
npm run build
git status
git add src/admin.jsx src/faculty.jsx src/ui.jsx src/main.jsx src/studentExport.js src/mobilePastels.css tests/student-export.test.cjs DEPLOY-ROSTER-UI.md
git diff --cached --stat
git commit -m "Add filtered student export, mobile pastel cards and result publication status"
git push origin main
```

No Firebase function deployment or Brevo changes are required when the previous backend is already deployed. Verify Vercel deployment and refresh the site. Native Android source is unchanged; a bundled Capacitor app will require a later build/sync to package the new web assets, whereas a remote-URL WebView will load the updated hosted UI.

## Manual checks
- Filter Super Admin students by college, department, semester, section, status and search. Export and compare all matching rows, including across pages.
- Filter Faculty My Students by assigned department/course/semester/section and search. Verify no out-of-scope students and matching count. The current student data model does not store distinct faculty-course enrollment. Existing API lists retain their 2,000-record source-query cap; the export includes the loaded matching records, not additional records beyond that cap.
- At a narrow mobile width, verify the pastel cards, dark mode, and exam-taking page.
- Select a completed exam, publish, verify green confirmation, refresh/reopen, verify it persists, and hide results. Check the student view and answer-key visibility. Try publishing an active exam and confirm rejection is shown rather than a false success.
- 89 regression tests passed locally with ExcelJS installed from the original bundle; 20 frontend files passed TypeScript syntax transpilation. Full Vite build could not run because the original Windows dependencies lack the Linux Rollup native module. Live browser/production deployment not verified.
