# Acceptance test checklist

**Delivery verification:** 8/8 pure exam-engine tests passed. JS/JSX syntax transpilation and Node syntax checks passed. npm registry access was unavailable in the authoring environment; no installed dependency build, real browser test, Firebase emulator integration or deployment has been performed. Use a staging project / emulator before actual college exams.

## Local emulator (optional; install Firebase CLI and Java as required)

Set `VITE_USE_EMULATORS=true` in a local `.env.local` and run `firebase emulators:start --only auth,firestore,functions`. Create test Auth users and the matching superadmin document via emulator UI at `http://localhost:4000`. The emulator does not send real FCM notifications or automatically execute all scheduler jobs. Run `npm run dev` in a second terminal. Never set the emulator flag on a live Vercel deployment.

## Run these tests and record evidence

- [ ] Super Admin can create college, department, semester, faculty and student, edit user and deactivate. Verify duplicate 13-digit roll and duplicate email rejected. Bulk import correct and malformed files.
- [ ] Faculty A and Faculty B in the same department create identical subject codes independently. Neither can read or mutate the other's subject, exam, question or results by direct API ID. Verify Super Admin can't use faculty actions.
- [ ] Student cannot access any other profile/inbox, question bank, paper, private attempt or result document through Firestore SDK. Test rules in the actual deployed project (especially if shared).
- [ ] Faculty creates course, subject, session, question bank, imports Excel and creates draft. Wrong-semester student assignment rejected. Publish freezes questions; editing bank afterward must not change attempt.
- [ ] Test start before schedule, after schedule, non-assigned account, wrong secret code, correct code. Verify one attempt and separate device lock. Test same-tab reload, faculty unlock and correct resumed answers.
- [ ] Verify server-clock timer, answer autosave, review and clear; test negative marking, random option answer mapping, manual submission and expiry. Try duplicate submit concurrently. Validate result against manual calculation.
- [ ] Switch tab, leave fullscreen, background app and test clipboard restriction. First warning should be debounced and startup should not immediately warn. Second recorded warning submits. Verify no false warning from app's own popup. Test mobile and accessibility.
- [ ] Disconnect internet during exam, try answer, reconnect, verify accepted answers remain. Test deadline while offline and scheduled finalization after closing browser. Verify faculty force-submit, extension and unlock events.
- [ ] Check results not visible until released; answer key stays hidden until separate visibility enabled. Verify PDF/XLSX contents and attendance. Confirm result release blocked while exam active.
- [ ] Target a department/semester/section and one student. Check only selected accounts receive inbox entries. In-app popup appears while online; read acknowledgement persists. Verify exam route queues popups. Enable web push and confirm foreground/background delivery; test sign-out and stale token removal.
- [ ] Build Android and iOS on supported toolchains; verify Firebase config, sign-in, app background monitoring, push token types and delivery, safe areas and native file export. Test actual Android screenshot restriction if optional patch applied. Test iOS limitations explicitly.
- [ ] Run concurrent load tests against a staging project with the expected number of students. Monitor Cloud Function/Firestore quota, cost, response time, scheduled expiry, errors, notification throughput, and data isolation.

Do not approve production use until all applicable tests pass and a college exam administrator signs off on the anti-cheating policy and incident-handling process.
