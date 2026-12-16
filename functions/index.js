const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');

const {
    hash,
    buildPaper,
    evaluate,
    publicQuestion,
    attemptId,
    allowedStudent
} = require('./engine');

initializeApp();

const db = getFirestore();
const auth = getAuth();

const region = 'asia-south1';
const c = name => db.collection('ttep_' + name);
const now = () => Date.now();

/* =====================================================
   COMMON HELPERS
===================================================== */

const fail = (message, code = 'invalid-argument') => {
    throw new HttpsError(code, message);
};

const need = (cond, message, code) => {
    if (!cond) fail(message, code);
};

const str = (v, max = 200) => {
    need(
        typeof v === 'string' &&
        v.trim().length > 0 &&
        v.trim().length <= max,
        'Invalid or missing text.'
    );

    return v.trim();
};

const opt = (v, max = 500) => v ? str(v, max) : '';

const id = v => {
    need(
        typeof v === 'string' &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(v),
        'Invalid record ID.'
    );

    return v;
};

const num = (v, min, max) => {
    const n = Number(v);

    need(
        Number.isFinite(n) && n >= min && n <= max,
        'Number outside permitted range.'
    );

    return n;
};

const integer = (v, min, max) => {
    const n = num(v, min, max);
    need(Number.isInteger(n), 'Integer required.');
    return n;
};

const role = (u, ...roles) => {
    need(
        roles.includes(u.role),
        'Access denied.',
        'permission-denied'
    );
};

const get = async (name, key) => {
    const s = await c(name).doc(id(key)).get();

    need(s.exists, 'Record not found.', 'not-found');

    return {
        id: s.id,
        ...s.data()
    };
};

const owned = async (name, key, u) => {
    const r = await get(name, key);

    need(
        r.ownerUid === u.uid,
        'Not your resource.',
        'permission-denied'
    );

    return r;
};

const rows = s => s.docs.map(d => ({
    id: d.id,
    ...d.data()
}));

const ownList = (name, u) =>
    c(name)
        .where('ownerUid', '==', u.uid)
        .limit(2000)
        .get()
        .then(rows);

const allList = name =>
    c(name)
        .limit(2000)
        .get()
        .then(rows);

/* =====================================================
   MULTIPLE DEPARTMENT HELPERS
===================================================== */

const validDepartmentId = v =>
    typeof v === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(v);

const assignedDepartmentIds = u => [
    ...new Set([
        u.departmentId,
        ...(
            u.role === 'faculty' &&
            Array.isArray(u.departmentIds)
                ? u.departmentIds
                : []
        )
    ].filter(validDepartmentId))
];

const facultyScope = (u, departmentId) =>
    u.role === 'faculty' &&
    assignedDepartmentIds(u).includes(departmentId);

const cleanUser = u => ({
    uid: u.uid || u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    active: u.active,
    deletionPending: u.deletionPending === true,
    mustChangePassword: u.mustChangePassword === true,
    collegeId: u.collegeId || '',
    departmentId: u.departmentId || '',

    ...(u.role === 'faculty'
        ? {
            departmentIds: assignedDepartmentIds(u)
        }
        : {}),

    semesterId: u.semesterId || '',
    section: u.section || '',
    rollNumber: u.rollNumber || ''
});

const save = async (name, key, data) => {
    const ref = key
        ? c(name).doc(id(key))
        : c(name).doc();

    await ref.set({
        ...data,
        updatedAt: now(),
        ...(!key ? { createdAt: now() } : {})
    }, {
        merge: true
    });

    return ref.id;
};

const audit = async (u, action, target) =>
    c('activity_logs').add({
        actorUid: u.uid,
        actorName: u.name,
        action,
        target: String(target || ''),
        createdAt: now()
    });

/* =====================================================
   INSTITUTION SCOPE
===================================================== */

async function scope(d, student = false) {

    const college = await get('colleges', d.collegeId);
    const dept = await get('departments', d.departmentId);

    need(
        college.active &&
        dept.active &&
        dept.collegeId === college.id,
        'Invalid college/department.'
    );

    let semesterId = '';

    if (student) {

        const sem = await get('semesters', d.semesterId);

        need(
            sem.active &&
            sem.departmentId === dept.id,
            'Invalid semester.'
        );

        semesterId = sem.id;
    }

    return {
        collegeId: college.id,
        departmentId: dept.id,
        semesterId
    };
}

/* =====================================================
   ELIGIBLE STUDENTS - MULTIPLE DEPARTMENTS
===================================================== */

async function eligible(u) {

    role(u, 'faculty');

    const departments = new Set(
        assignedDepartmentIds(u)
    );

    const students = rows(
        await c('users')
            .where('collegeId', '==', u.collegeId)
            .limit(2000)
            .get()
    );

    return students.filter(s =>
        departments.has(s.departmentId) &&
        allowedStudent(
            {
                ...u,
                departmentId: s.departmentId
            },
            s
        )
    );
}

/* =====================================================
   CREATE USER
===================================================== */

async function createUser(u, d) {

    role(u, 'superadmin');

    const userRole = str(d.role);

    need(
        ['faculty', 'student'].includes(userRole),
        'Invalid role.'
    );

    const sc = await scope(
        d,
        userRole === 'student'
    );

    const email = str(d.email).toLowerCase();
    const name = str(d.name);
    const password = str(d.password, 128);

    need(
        password.length >= 8,
        'Password must contain at least 8 characters.'
    );

    const rollNumber = userRole === 'student'
        ? str(d.rollNumber, 30)
        : '';

    if (rollNumber) {

        need(
            /^\d{13}$/.test(rollNumber),
            'Roll number must be 13 digits.'
        );
    }

    const lock = rollNumber
        ? c('roll_locks').doc(
            hash(sc.collegeId + ':' + rollNumber)
        )
        : null;

    let rec;

    try {

        rec = await auth.createUser({
            email,
            password,
            displayName: name
        });

        await db.runTransaction(async t => {

            if (lock) {

                const s = await t.get(lock);

                need(
                    !s.exists,
                    'Roll number already registered.',
                    'already-exists'
                );

                t.create(lock, {
                    uid: rec.uid
                });
            }

            t.create(
                c('users').doc(rec.uid),
                {
                    uid: rec.uid,
                    name,
                    email,
                    role: userRole,
                    active: true,
                    mustChangePassword: true,

                    ...sc,

                    ...(userRole === 'faculty'
                        ? {
                            departmentIds: [
                                sc.departmentId
                            ]
                        }
                        : {}),

                    rollNumber,
                    section: opt(d.section, 30),
                    createdAt: now()
                }
            );
        });

    } catch (e) {

        if (rec) {
            await auth.deleteUser(rec.uid).catch(() => {});
        }

        if (e instanceof HttpsError) {
            throw e;
        }

        fail(
            e.code === 'auth/email-already-exists'
                ? 'Email already exists in Firebase Authentication. Link using the setup script only after verification.'
                : 'Could not create user. Check authentication configuration.',
            'failed-precondition'
        );
    }

    await audit(u, 'createUser', rec.uid);
    await queueEmailSafe('account:'+rec.uid,[{id:rec.uid,email}],'Your TTEP account is ready');

    return {
        id: rec.uid
    };
}

/* =====================================================
   ACTIVATE / DEACTIVATE USER
===================================================== */

async function userStatus(u, d) {

    role(u, 'superadmin');

    const ref = c('users').doc(id(d.id));
    const active = d.active === true;

    await db.runTransaction(async t => {

        const s = await t.get(ref);

        need(
            s.exists,
            'Record not found.',
            'not-found'
        );

        need(
            s.data().role !== 'superadmin',
            'Cannot modify super admin.'
        );

        need(
            !s.data().deletionPending,
            'Account deletion is pending. Retry deletion instead.',
            'failed-precondition'
        );

        t.update(ref, {
            active,
            updatedAt: now()
        });
    });

    await audit(u, 'userStatus', ref.id);

    return {
        ok: true
    };
}

/* =====================================================
   UPDATE USER
===================================================== */

async function updateUser(u, d) {

    role(u, 'superadmin');

    const ref = c('users').doc(id(d.id));

    const name = str(d.name);
    const section = opt(d.section, 30);
    const collegeId = id(d.collegeId);
    const departmentId = id(d.departmentId);

    const log = c('activity_logs').doc();

    await db.runTransaction(async t => {

        const fresh = await t.get(ref);

        need(
            fresh.exists,
            'Record not found.',
            'not-found'
        );

        const p = fresh.data();

        need(
            ['student', 'faculty'].includes(p.role) &&
            !p.deletionPending,
            'Account cannot be edited.',
            'failed-precondition'
        );

        need(
            collegeId === p.collegeId,
            'College cannot be changed after registration.'
        );

        const student = p.role === 'student';

        const semesterId = student
            ? id(d.semesterId)
            : '';

        const [college, dept, sem] =
            await Promise.all([
                t.get(c('colleges').doc(collegeId)),
                t.get(c('departments').doc(departmentId)),

                ...(student
                    ? [
                        t.get(
                            c('semesters').doc(semesterId)
                        )
                    ]
                    : [])
            ]);

        need(
            college.exists &&
            college.data().active === true &&
            dept.exists &&
            dept.data().active === true &&
            dept.data().collegeId === collegeId,
            'Invalid college/department.'
        );

        if (student) {

            need(
                sem.exists &&
                sem.data().active === true &&
                sem.data().departmentId === departmentId,
                'Select a valid semester in the new department.'
            );
        }

        const changed =
            departmentId !== p.departmentId ||
            semesterId !== (p.semesterId || '');

        if (student && changed) {

            const attempts = await t.get(
                c('exam_attempts')
                    .where('studentUid', '==', ref.id)
                    .where('status', '==', 'active')
                    .limit(1)
            );

            need(
                attempts.empty,
                'Student has an active exam. Submit it or wait for expiry before changing department or semester.',
                'failed-precondition'
            );
        }

        let departmentPatch = {};

        if (!student) {

            const candidates = assignedDepartmentIds(p)
                .filter(x =>
                    x !== p.departmentId &&
                    x !== departmentId
                );

            const extra = await Promise.all(
                candidates.map(x =>
                    t.get(c('departments').doc(x))
                )
            );

            const departmentIds = [
                departmentId,

                ...extra
                    .filter(x =>
                        x.exists &&
                        x.data().active === true &&
                        x.data().collegeId === collegeId
                    )
                    .map(x => x.id)
            ];

            departmentPatch = {
                departmentIds
            };
        }

        t.update(ref, {
            collegeId,
            departmentId,
            semesterId,
            name,
            section,
            ...departmentPatch,
            updatedAt: now()
        });

        t.create(log, {
            actorUid: u.uid,
            actorName: u.name,

            action: changed
                ? 'updateUserScope'
                : 'updateUser',

            target: ref.id,

            previousDepartmentId:
                p.departmentId || '',

            departmentId,

            previousSemesterId:
                p.semesterId || '',

            semesterId,

            createdAt: now()
        });
    });

    return {
        ok: true
    };
}

/* =====================================================
   ASSIGN MULTIPLE DEPARTMENTS TO FACULTY
===================================================== */

async function assignFacultyBranches(u, d) {

    role(u, 'superadmin');

    const facultyId = id(d.facultyId);
    const expectedPrimary = id(d.expectedPrimary);

    need(
        Array.isArray(d.departmentIds) &&
        d.departmentIds.length > 0 &&
        d.departmentIds.length <= 100,
        'Select 1–100 departments.'
    );

    const selected = [
        ...new Set(
            d.departmentIds.map(id)
        )
    ];

    const ref = c('users').doc(facultyId);

    const actorRef = c('users').doc(
        id(u.uid)
    );

    const log = c('activity_logs').doc();

    return db.runTransaction(async t => {

        const [actor, target] =
            await Promise.all([
                t.get(actorRef),
                t.get(ref)
            ]);

        need(
            actor.exists &&
            actor.data().role === 'superadmin' &&
            actor.data().active === true &&
            !actor.data().deletionPending,
            'Super Admin access required.',
            'permission-denied'
        );

        need(
            target.exists &&
            target.data().role === 'faculty' &&
            !target.data().deletionPending,
            'Faculty account not found.',
            'not-found'
        );

        const p = target.data();

        need(
            p.departmentId === expectedPrimary,
            'Primary department changed. Refresh and try again.',
            'failed-precondition'
        );

        need(
            selected.includes(p.departmentId),
            'Keep the primary department assigned.'
        );

        const [college, ...departments] =
            await Promise.all([

                t.get(
                    c('colleges').doc(
                        id(p.collegeId)
                    )
                ),

                ...selected.map(x =>
                    t.get(
                        c('departments').doc(x)
                    )
                )
            ]);

        need(
            college.exists &&
            college.data().active === true,
            'Faculty college is inactive.',
            'failed-precondition'
        );

        need(
            departments.every(x =>
                x.exists &&
                x.data().active === true &&
                x.data().collegeId === p.collegeId
            ),
            'All selected departments must be active and belong to the faculty college.'
        );

        const departmentIds = [
            p.departmentId,

            ...selected.filter(x =>
                x !== p.departmentId
            )
        ];

        t.update(ref, {
            departmentIds,
            updatedAt: now(),
            departmentAssignmentsUpdatedAt: now(),
            departmentAssignmentsUpdatedBy: u.uid
        });

        t.create(log, {
            actorUid: u.uid,
            actorName: actor.data().name || u.uid,
            action: 'assignFacultyBranches',
            target: facultyId,

            previousDepartmentIds:
                assignedDepartmentIds(p),

            departmentIds,

            createdAt: now()
        });

        return {
            ok: true,
            facultyId,
            departmentIds
        };
    });
}

/* =====================================================
   FACULTY ASSIGNMENT CALLABLE FUNCTION
===================================================== */

exports.assignFacultyBranches = onCall({

    region,
    invoker: 'public',
    cors: true,
    timeoutSeconds: 120,
    memory: '256MiB',
    maxInstances: 5

}, async request => {

    need(
        request.auth,
        'Login required.',
        'unauthenticated'
    );

    const uid = request.auth.uid;

    const actor = await get('users', uid);

    need(
        actor.active === true &&
        !actor.deletionPending &&
        actor.role === 'superadmin',
        'Super Admin access required.',
        'permission-denied'
    );

    try {

        return await assignFacultyBranches(
            {
                ...actor,
                uid
            },
            request.data || {}
        );

    } catch (e) {

        if (e instanceof HttpsError) {
            throw e;
        }

        console.error(
            'Faculty department assignment failed',
            {
                code: String(e?.code || 'unknown')
            }
        );

        fail(
            'Unable to save faculty departments. Check Cloud Functions logs.',
            'internal'
        );
    }
});

/* =====================================================
   PERMANENT STUDENT DELETION
===================================================== */

async function deleteStudent(u, d) {

    role(u, 'superadmin');

    const uid = id(d.id);

    const ref = c('users').doc(uid);

    need(
        uid !== u.uid,
        'Cannot delete your own account.',
        'permission-denied'
    );

    need(
        d.confirmSharedAuth === true,
        'Confirm deletion of the shared Firebase Authentication account.'
    );

    const student = await db.runTransaction(async t => {

        const snap = await t.get(ref);

        need(
            snap.exists,
            'Student account not found.',
            'not-found'
        );

        const s = snap.data();

        need(
            s.role === 'student' &&
            (!s.uid || s.uid === uid),
            'Only student accounts may be deleted.',
            'permission-denied'
        );

        need(
            typeof s.rollNumber === 'string' &&
            s.rollNumber.length > 0 &&
            d.confirmation === s.rollNumber,
            'Roll number confirmation does not match.'
        );

        const attempts = await t.get(
            c('exam_attempts')
                .where('studentUid', '==', uid)
                .where('status', '==', 'active')
                .limit(1)
        );

        need(
            attempts.empty,
            'Student has an active exam. Submit it or wait for expiry before deleting.',
            'failed-precondition'
        );

        t.update(ref, {
            active: false,
            deletionPending: true,
            updatedAt: now()
        });

        return s;
    });

    try {

        try {

            await auth.deleteUser(uid);

        } catch (e) {

            if (e.code !== 'auth/user-not-found') {
                throw e;
            }
        }

        const tokens = c('device_tokens')
            .where('uid', '==', uid);

        for (;;) {

            const snap = await tokens.limit(400).get();

            if (snap.empty) break;

            const batch = db.batch();

            for (const token of snap.docs) {
                batch.delete(token.ref);
            }

            await batch.commit();
        }

        await db.recursiveDelete(
            c('inboxes').doc(uid)
        );

        // Remove private practice receipts and submitted source text; official exams remain.
        for (;;) {
            const snap=await c('learning_attempts').where('studentUid','==',uid).limit(400).get();
            if(snap.empty)break;
            const batch=db.batch();for(const item of snap.docs)batch.delete(item.ref);await batch.commit();
        }

        const assignments = await c('exam_assignments')
            .where('studentUid', '==', uid)
            .get();

        for (const a of assignments.docs.filter(x =>
            x.data().retry &&
            !x.data().retry.used
        )) {

            await db.runTransaction(async t => {

                const fresh = await t.get(a.ref);

                const retry = fresh.data()?.retry;

                if (retry && !retry.used) {

                    t.update(a.ref, {
                        retry: {
                            ...retry,
                            used: true,
                            cancelledAt: now(),
                            cancelReason: 'account-deleted'
                        }
                    });
                }
            });
        }

        const lock = student.rollNumber
            ? c('roll_locks').doc(
                hash(
                    student.collegeId +
                    ':' +
                    student.rollNumber
                )
            )
            : null;

        const log = c('activity_logs').doc();

        await db.runTransaction(async t => {

            const current = await t.get(ref);

            if (!current.exists) return;

            need(
                current.data().role === 'student' &&
                current.data().deletionPending === true,
                'Account deletion state changed.',
                'failed-precondition'
            );

            const existingLock = lock
                ? await t.get(lock)
                : null;

            if (
                existingLock?.exists &&
                existingLock.data().uid === uid
            ) {
                t.delete(lock);
            }

            t.delete(ref);
            t.delete(c('personal_profiles').doc(uid));

            t.create(log, {
                actorUid: u.uid,
                actorName: u.name,
                action: 'deleteStudent',
                target: uid,
                createdAt: now()
            });
        });

    } catch (e) {

        console.error(
            'Student deletion incomplete',
            {
                code: String(e?.code || 'unknown')
            }
        );

        fail(
            'Deletion is incomplete. Account is inactive; retry the delete action. If it persists, check Firebase service-account permissions and function logs.',
            'failed-precondition'
        );
    }

    return {
        ok: true
    };
}

/* =====================================================
   INSTITUTION MASTER MANAGEMENT
===================================================== */

async function master(u, d) {

    role(u, 'superadmin');

    const name = d.kind;

    need(
        ['colleges', 'departments', 'semesters']
            .includes(name),
        'Unknown master.'
    );

    let data = {
        name: str(d.name),
        active: d.active !== false
    };

    if (name === 'departments') {

        const p = await get(
            'colleges',
            d.collegeId
        );

        need(p.active, 'College inactive.');

        data.collegeId = p.id;
    }

    if (name === 'semesters') {

        const p = await get(
            'departments',
            d.departmentId
        );

        need(p.active, 'Department inactive.');

        data.departmentId = p.id;
        data.collegeId = p.collegeId;
    }

    if (d.id) {

        const old = await get(name, d.id);

        need(
            (
                !data.collegeId ||
                old.collegeId === data.collegeId
            ) &&
            (
                !data.departmentId ||
                old.departmentId === data.departmentId
            ),
            'Cannot move an existing master.'
        );
    }

    const key = await save(
        name,
        d.id,
        data
    );

    await audit(
        u,
        'save ' + name,
        key
    );

    return {
        id: key
    };
}

/* =====================================================
   FACULTY ACADEMIC MANAGEMENT
   MULTIPLE DEPARTMENT SUPPORT
===================================================== */

// Academic scope is validated on the server; dropdowns are not access controls.
async function academic(u,d){
    role(u,'faculty');
    const name=d.kind;
    need(['courses','subjects','exam_sessions'].includes(name),'Unknown academic record.');
    const previous=d.id?await owned(name,d.id,u):null;
    const departmentId=id(d.departmentId||previous?.departmentId||u.departmentId);
    need(!previous||previous.departmentId===departmentId,'Cannot move an existing academic record to another department.');
    need(facultyScope(u,departmentId),'Department not assigned to you.','permission-denied');
    const dept=await get('departments',departmentId);
    need(dept.active===true&&dept.collegeId===u.collegeId,'Invalid department.');
    const data={name:str(d.name),ownerUid:u.uid,collegeId:u.collegeId,departmentId,active:d.active!==false};
    if(name==='exam_sessions'&&previous&&!previous.courseId&&!d.courseId&&!d.semesterId){
        // Retain old department-wide sessions without inventing historical relationships.
        data.academicYear=str(d.academicYear,30);data.description=opt(d.description);
        return {id:await save(name,d.id,data)};
    }
    if(name==='subjects'||name==='exam_sessions'){
        const course=await owned('courses',d.courseId,u);
        const sem=await get('semesters',d.semesterId);
        need((course.active||previous?.courseId===course.id)&&course.collegeId===u.collegeId&&course.departmentId===departmentId,'Course must belong to the selected department.');
        need(sem.active===true&&sem.departmentId===departmentId&&(!sem.collegeId||sem.collegeId===u.collegeId),'Semester must belong to the selected department.');
        data.courseId=course.id;data.semesterId=sem.id;
        if(name==='subjects'){
            // Do not change academic scope after exams reference a subject.
            if(previous&&(previous.courseId!==course.id||previous.semesterId!==sem.id)){
                const refs=await c('exams').where('subjectId','==',previous.id).limit(1).get();
                need(refs.empty,'Subject already has examinations. Create a new subject instead of moving its course or semester.','failed-precondition');
            }
            data.code=str(d.code,40);
        }else{
            need(!previous?.courseId||previous.courseId===course.id,'An existing linked session cannot change course.');
            need(!previous?.semesterId||previous.semesterId===sem.id,'An existing linked session cannot change semester.');
            if(previous&&!previous.courseId){
                const exams=rows(await c('exams').where('sessionId','==',previous.id).get());
                const subjectIds=[...new Set(exams.map(e=>e.subjectId).filter(Boolean))];
                const subjects=subjectIds.length?await db.getAll(...subjectIds.map(x=>c('subjects').doc(id(x)))):[];
                need(exams.every(e=>e.ownerUid===u.uid&&e.departmentId===departmentId&&e.semesterId===sem.id)&&subjects.every(s=>s.exists&&s.data().ownerUid===u.uid&&s.data().courseId===course.id),'Legacy session spans different scopes or has missing references. Keep it for historical exams and create a new linked session.','failed-precondition');
            }
            data.academicYear=str(d.academicYear,30);data.description=opt(d.description);
        }
    }
    return {id:await save(name,d.id,data)};
}
function validateExamSession(subject,session,previous=null){
    // Existing exams may keep a historical session link, even if it predates scoped sessions.
    if(previous&&previous.subjectId===subject.id&&previous.sessionId===session.id)return;
    need(subject.departmentId===session.departmentId&&(!session.courseId||session.courseId===subject.courseId)&&(!session.semesterId||session.semesterId===subject.semesterId),'Exam session does not match the selected department, course or semester.');
}
function questionData(d) {

    need(
        Array.isArray(d.options) &&
        d.options.length === 4,
        'Exactly four options required.'
    );

    return {

        text: str(d.text, 2000),

        options: d.options.map(x =>
            str(x, 500)
        ),

        correct: integer(d.correct, 0, 3),

        explanation: opt(d.explanation, 1500),

        unit: opt(d.unit, 80),

        difficulty: [
            'Easy',
            'Medium',
            'Hard'
        ].includes(d.difficulty)
            ? d.difficulty
            : 'Medium'
    };
}

async function questions(u, d) {

    role(u, 'faculty');

    const subject = await owned(
        'subjects',
        d.subjectId,
        u
    );

    need(subject.active, 'Subject inactive.');

    const items = Array.isArray(d.items)
        ? d.items
        : [d];

    need(
        items.length > 0 &&
        items.length <= 100,
        'Import 1–100 questions per request.'
    );

    const checked = items.map(questionData);

    const batch = db.batch();

    for (let i = 0; i < items.length; i++) {

        const q = items[i];
        const value = checked[i];

        let ref;

        if (q.id) {

            const old = await owned(
                'question_bank',
                q.id,
                u
            );

            need(
                old.subjectId === subject.id,
                'Question subject cannot be moved.'
            );

            ref = c('question_bank').doc(q.id);

        } else {

            ref = c('question_bank').doc();
        }

        const {
            correct,
            explanation,
            ...pub
        } = value;

        batch.set(ref, {
            ...pub,
            ownerUid: u.uid,
            subjectId: subject.id,
            updatedAt: now()
        });

        batch.set(
            c('answer_keys').doc(ref.id),
            {
                ownerUid: u.uid,
                correct,
                explanation
            }
        );
    }

    await batch.commit();

    return {
        count: items.length
    };
}

async function questionList(u, d) {

    role(u, 'faculty');

    await owned(
        'subjects',
        d.subjectId,
        u
    );

    const qs = rows(
        await c('question_bank')
            .where('subjectId', '==', d.subjectId)
            .limit(2000)
            .get()
    ).filter(q =>
        q.ownerUid === u.uid
    );

    const refs = qs.map(q =>
        c('answer_keys').doc(q.id)
    );

    const keys = refs.length
        ? await db.getAll(...refs)
        : [];

    return qs.map((q, i) => ({
        ...q,

        correct:
            keys[i].data()?.correct,

        explanation:
            keys[i].data()?.explanation || ''
    }));
}

async function removeQuestion(u, d) {

    role(u, 'faculty');

    await owned(
        'question_bank',
        d.id,
        u
    );

    const b = db.batch();

    b.delete(
        c('question_bank').doc(d.id)
    );

    b.delete(
        c('answer_keys').doc(d.id)
    );

    await b.commit();

    return {
        ok: true
    };
}

/* =====================================================
   EXAM EDITING HELPERS
===================================================== */

const attemptsForExam = eid =>
    c('exam_attempts')
        .where('examId', '==', eid);

const resultsLocked = e => !!(
    e.resultsPublished ||
    e.answerKeyVisible ||
    e.resultsEverPublished
);

function exposedQuestions(e) {

    return [
        ...new Set([

            ...(e.exposedQuestionIds || []),

            ...(
                (
                    e.answerKeyVisible ||
                    (
                        resultsLocked(e) &&
                        !Array.isArray(e.exposedQuestionIds)
                    )
                )
                    ? (e.questionIds || [])
                    : []
            )
        ])
    ];
}

function futureReleasePatch(
    e,
    questionIds,
    studentIds,
    attempted,
    endAt
) {

    const exposed = exposedQuestions(e);

    const future =
        endAt > now() &&
        studentIds.some(uid =>
            !attempted.has(uid)
        );

    if (future) {

        const blocked = new Set(exposed);

        need(
            !questionIds.some(q =>
                blocked.has(q)
            ),
            'An answer key may already have been shared. Select fresh questions before reopening this exam for students who have not attempted it.',
            'failed-precondition'
        );
    }

    return {

        exposedQuestionIds: exposed,

        resultsEverPublished:
            resultsLocked(e),

        ...(future
            ? {
                resultsPublished: false,
                answerKeyVisible: false
            }
            : {})
    };
}

async function examEditInfo(u, d) {

    role(u, 'faculty');

    const e = await owned(
        'exams',
        d.id,
        u
    );

    need(
        e.status === 'published',
        'Only published exams use this editor.'
    );

    const [attempts, paper] =
        await Promise.all([

            attemptsForExam(e.id)
                .select('studentUid', 'status')
                .get(),

            c('exam_papers').doc(e.id).get()
        ]);

    const {
        secretHash,
        legacyResumeSecretHash,
        exposedQuestionIds,
        ...exam
    } = e;

    return {

        exam: {
            ...exam,
            hasSecret: !!secretHash
        },

        mode: 'full',

        attemptCount: attempts.size,

        resultsReleased:
            !!e.resultsPublished,

        exposedQuestionIds:
            exposedQuestions(e),

        frozenQuestions:
            (paper.data()?.paper || [])
                .map(({ id, text }) => ({
                    id,
                    text
                }))
    };
}

async function editPublishedDetails(u, d) {

    role(u, 'faculty');

    const ref = c('exams').doc(id(d.id));

    await db.runTransaction(async t => {

        const s = await t.get(ref);
        const e = s.data();

        need(
            s.exists &&
            e.ownerUid === u.uid,
            'Not your exam.',
            'permission-denied'
        );

        need(
            e.status === 'published',
            'Only published exams use this editor.'
        );

        need(
            e.updatedAt === d.updatedAt,
            'Exam changed. Close the editor and reopen it.',
            'failed-precondition'
        );

        const patch = {
            title: str(d.title),
            instructions: opt(d.instructions, 3000),
            updatedAt: now()
        };

        if (
            d.startAt !== undefined ||
            d.endAt !== undefined
        ) {

            const startAt = integer(d.startAt, 1, 9e15);
            const endAt = integer(d.endAt, 1, 9e15);

            need(
                endAt > startAt,
                'End time must follow start time.'
            );

            const attempts = await t.get(
                attemptsForExam(ref.id)
                    .select('studentUid')
            );

            if (
                startAt !== e.startAt ||
                endAt !== e.endAt
            ) {

                Object.assign(
                    patch,

                    futureReleasePatch(
                        e,
                        e.questionIds,
                        e.studentIds,

                        new Set(
                            attempts.docs.map(x =>
                                x.data().studentUid
                            )
                        ),

                        endAt
                    )
                );
            }

            Object.assign(patch, {
                startAt,
                endAt
            });
        }

        t.update(ref, patch);
    });

    await audit(
        u,
        'editPublishedDetails',
        ref.id
    );

    return {
        id: ref.id
    };
}

/* =====================================================
   CREATE / UPDATE EXAM
===================================================== */

async function saveExam(u, d) {

    role(u, 'faculty');

    const previous = d.id
        ? await owned('exams', d.id, u)
        : null;

    const published =
        previous?.status === 'published';

    if (published) {

        need(
            previous.updatedAt === d.updatedAt,
            'Exam changed. Close the editor and reopen it.',
            'failed-precondition'
        );
    }

    const subject = await owned(
        'subjects',
        d.subjectId,
        u
    );

    const session = await owned(
        'exam_sessions',
        d.sessionId,
        u
    );

    need(
        (
            subject.active ||
            previous?.subjectId === subject.id
        ) &&
        (
            session.active ||
            previous?.sessionId === session.id
        ),
        'Subject/session inactive.'
    );

    const startAt = integer(d.startAt, 1, 9e15);
    const endAt = integer(d.endAt, 1, 9e15);

    need(
        endAt > startAt,
        'End time must follow start time.'
    );

    const count = integer(d.count, 1, 200);
    const duration = integer(d.duration, 1, 240);
    const marks = num(d.marks, 0.01, 100);
    const negative = num(d.negative || 0, 0, marks);

    const warningLimit = integer(
        d.warningLimit,
        1,
        10
    );

    const studentIds = [
        ...new Set(
            Array.isArray(d.studentIds)
                ? d.studentIds.map(id)
                : []
        )
    ];

    need(
        studentIds.length > 0 &&
        studentIds.length <= 400,
        'Select 1–400 students.'
    );

    need(
        subject.collegeId === u.collegeId &&
        session.collegeId === u.collegeId &&
        facultyScope(u, subject.departmentId) &&
        facultyScope(u, session.departmentId),
        'Subject/session department not assigned.',
        'permission-denied'
    );

    validateExamSession(subject,session,previous);
    const es = await eligible(u);

    const allowed = new Set(
        es.filter(s =>
            s.departmentId === subject.departmentId &&
            s.semesterId === subject.semesterId
        ).map(s => s.id)
    );

    need(
        studentIds.every(x =>
            allowed.has(x)
        ),
        'Student outside the subject semester or department.'
    );

    const questionIds = [
        ...new Set(
            Array.isArray(d.questionIds)
                ? d.questionIds.map(id)
                : []
        )
    ];

    need(
        questionIds.length >= count &&
        questionIds.length <= 400,
        'Select enough questions (maximum pool 400).'
    );

    const qs = await questionList(u, {
        subjectId: subject.id
    });

    const map = new Map(
        qs.map(q => [
            q.id,
            q
        ])
    );

    if (
        published &&
        previous.subjectId === subject.id
    ) {

        const frozen = await c('exam_papers')
            .doc(previous.id)
            .get();

        need(
            frozen.exists,
            'Published question paper missing.'
        );

        for (const q of frozen.data().paper) {
            map.set(q.id, q);
        }
    }

    need(
        questionIds.every(x =>
            map.has(x) &&
            Number.isInteger(
                map.get(x).correct
            )
        ),
        'Invalid question selection.'
    );

    const exam = {

        ownerUid: u.uid,
        collegeId: u.collegeId,

        departmentId:
            subject.departmentId,

        semesterId:
            subject.semesterId,

        courseId: subject.courseId || '',

        subjectId:
            subject.id,

        subjectName:
            subject.name,

        subjectCode:
            subject.code,

        sessionId:
            session.id,

        sessionName:
            session.name,

        title: str(d.title),

        instructions:
            opt(d.instructions, 3000),

        startAt,
        endAt,
        count,
        duration,
        marks,
        negative,
        warningLimit,

        passPercentage:
            num(d.passPercentage ?? 40, 0, 100),

        randomQuestions:
            d.randomQuestions !== false,

        randomOptions:
            d.randomOptions !== false,

        strict:
            d.strict !== false,

        studentIds,
        questionIds,

        secretHash:
            d.secret
                ? hash(str(d.secret, 100))
                : '',

        resultsPublished: false,
        answerKeyVisible: false,
        status: 'draft'
    };

    const ref = d.id
        ? c('exams').doc(id(d.id))
        : c('exams').doc();

    if (published) {

        const paper = questionIds.map(q => {

            const {
                id,
                text,
                options,
                correct,
                explanation
            } = map.get(q);

            return {
                id,
                text,
                options,
                correct,
                explanation: explanation || ''
            };
        });

        need(
            Buffer.byteLength(
                JSON.stringify(paper)
            ) < 650000,
            'Question pool is too large.'
        );

        await db.runTransaction(async t => {

            const s = await t.get(ref);
            const e = s.data();

            need(
                s.exists &&
                e.ownerUid === u.uid,
                'Not your exam.',
                'permission-denied'
            );

            need(
                e.status === 'published' &&
                e.updatedAt === previous.updatedAt,
                'Exam changed. Reopen the editor.',
                'failed-precondition'
            );

            const [attempts, assignments] =
                await Promise.all([

                    t.get(
                        attemptsForExam(ref.id)
                            .select('studentUid')
                    ),

                    t.get(
                        c('exam_assignments')
                            .where('examId', '==', ref.id)
                    )
                ]);

            need(
                !assignments.docs.some(s =>
                    pendingRetry(s.data())
                ),
                'Wait until pending reattempts start or expire before changing the full exam settings. You can still save title and dates.',
                'failed-precondition'
            );

            const attempted = new Set(
                attempts.docs.map(x =>
                    x.data().studentUid
                )
            );

            const releasePatch =
                futureReleasePatch(
                    e,
                    questionIds,
                    studentIds,
                    attempted,
                    endAt
                );

            if (!d.secret && !d.clearSecret) {

                exam.secretHash =
                    e.secretHash || '';
            }

            const {
                status,
                resultsPublished,
                answerKeyVisible,
                ...patch
            } = exam;

            t.update(ref, {
                ...patch,
                ...releasePatch,

                legacyResumeSecretHash:
                    e.legacyResumeSecretHash ??
                    e.secretHash ??
                    '',

                updatedAt: now()
            });

            t.set(
                c('exam_papers').doc(ref.id),
                {
                    ownerUid: u.uid,
                    paper
                }
            );

            const oldStudents = new Set(e.studentIds);
            const newStudents = new Set(studentIds);

            need(

                [...oldStudents].filter(x =>
                    !newStudents.has(x)
                ).length +

                [...newStudents].filter(x =>
                    !oldStudents.has(x)
                ).length <= 450,

                'Too many assignment changes in one save. Change students in smaller groups.'
            );

            for (const uid of oldStudents) {

                if (
                    !newStudents.has(uid) &&
                    !attempted.has(uid)
                ) {

                    t.delete(
                        c('exam_assignments')
                            .doc(
                                attemptId(ref.id, uid)
                            )
                    );
                }
            }

            for (const uid of newStudents) {

                if (!oldStudents.has(uid)) {

                    t.set(
                        c('exam_assignments')
                            .doc(
                                attemptId(ref.id, uid)
                            ),
                        {
                            examId: ref.id,
                            studentUid: uid,
                            ownerUid: u.uid
                        }
                    );
                }
            }
        });

        await audit(
            u,
            'editPublishedExam',
            ref.id
        );

    } else {

        await db.runTransaction(async t => {

            if (d.id) {

                const s = await t.get(ref);

                need(
                    s.exists &&
                    s.data().ownerUid === u.uid &&
                    s.data().status === 'draft',
                    'Only own draft can be edited.',
                    'permission-denied'
                );

                if (!d.secret && !d.clearSecret) {

                    exam.secretHash =
                        s.data().secretHash || '';
                }
            }

            t.set(ref, {
                ...exam,
                updatedAt: now(),

                ...(!d.id
                    ? { createdAt: now() }
                    : {})

            }, {
                merge: true
            });
        });
    }

    return {
        id: ref.id
    };
}

/* =====================================================
   PUBLISH EXAM
===================================================== */

async function publish(u, d) {

    role(u, 'faculty');

    const e = await owned(
        'exams',
        d.id,
        u
    );

    need(
        e.status === 'draft' &&
        e.endAt > now(),
        'Only a future or active draft may be published.'
    );

    const qs = await questionList(u, {
        subjectId: e.subjectId
    });

    const map = new Map(
        qs.map(q => [
            q.id,
            q
        ])
    );

    const paper = e.questionIds.map(q =>
        map.get(q)
    );

    need(
        paper.every(q =>
            q &&
            Number.isInteger(q.correct)
        ),
        'Some selected questions no longer exist.'
    );

    need(
        Buffer.byteLength(
            JSON.stringify(
                paper.map(({
                    id,
                    text,
                    options,
                    correct,
                    explanation
                }) => ({
                    id,
                    text,
                    options,
                    correct,
                    explanation
                }))
            )
        ) < 650000,
        'Question pool is too large for one exam. Reduce its size.'
    );

    const subject = await owned(
        'subjects',
        e.subjectId,
        u
    );

    const session = await owned(
        'exam_sessions',
        e.sessionId,
        u
    );

    need(
        subject.collegeId === u.collegeId &&
        session.collegeId === u.collegeId &&
        facultyScope(u, subject.departmentId) &&
        facultyScope(u, session.departmentId) &&
        subject.semesterId === e.semesterId &&
        e.departmentId === subject.departmentId,
        'Exam scope no longer assigned. Edit the draft before publishing.',
        'permission-denied'
    );

    validateExamSession(subject,session);
    const allowed = new Set(
        (await eligible(u))
            .filter(s =>
                s.departmentId === subject.departmentId &&
                s.semesterId === e.semesterId
            )
            .map(s => s.id)
    );

    need(
        e.studentIds.every(x =>
            allowed.has(x)
        ),
        'Some students are no longer eligible.'
    );

    const ref = c('exams').doc(e.id);

    await db.runTransaction(async t => {

        const s = await t.get(ref);

        need(
            s.data().status === 'draft' &&
            s.data().updatedAt === e.updatedAt,
            'Draft changed; refresh and retry.'
        );

        t.update(ref, {
            status: 'published',
            publishedAt: now()
        });

        t.set(
            c('exam_papers').doc(e.id),
            {
                ownerUid: u.uid,

                paper: paper.map(({
                    id,
                    text,
                    options,
                    correct,
                    explanation
                }) => ({
                    id,
                    text,
                    options,
                    correct,
                    explanation
                }))
            }
        );

        for (const uid of e.studentIds) {

            t.set(
                c('exam_assignments')
                    .doc(
                        attemptId(e.id, uid)
                    ),
                {
                    examId: e.id,
                    studentUid: uid,
                    ownerUid: u.uid
                }
            );
        }
    });

    await audit(
        u,
        'publishExam',
        e.id
    );

    return {
        ok: true
    };
}

/* =====================================================
   PUBLIC EXAM INFORMATION
===================================================== */

const examPublic = e => ({

    id: e.id,
    title: e.title,
    subjectName: e.subjectName,
    subjectCode: e.subjectCode,
    sessionName: e.sessionName,

    startAt: e.startAt,
    endAt: e.endAt,

    count: e.count,
    duration: e.duration,
    marks: e.marks,
    negative: e.negative,

    warningLimit: e.warningLimit,
    strict: e.strict,
    instructions: e.instructions,

    hasSecret: !!e.secretHash,

    status: e.status,
    resultsPublished: e.resultsPublished,
    answerKeyVisible: e.answerKeyVisible
});

/* =====================================================
   STUDENT EXAM LIST
===================================================== */

async function studentExams(u) {

    role(u, 'student');

    const assignments = rows(
        await c('exam_assignments')
            .where('studentUid', '==', u.uid)
            .limit(2000)
            .get()
    );

    if (!assignments.length) return [];

    const refs = assignments.map(x =>
        c('exams').doc(x.examId)
    );

    const ats = assignments.map(x =>
        c('exam_attempts')
            .doc(
                attemptId(x.examId, u.uid)
            )
    );

    const [exams, attempts] =
        await Promise.all([
            db.getAll(...refs),
            db.getAll(...ats)
        ]);

    return exams.flatMap((s, i) => {

        if (!s.exists) return [];

        const e = s.data();
        const a = attempts[i].data();

        const pub = examPublic({
            id: s.id,
            ...e
        });

        const retry = pendingRetry(assignments[i]);

        if (
            retry &&
            a?.status === 'submitted'
        ) {

            return [{
                ...pub,

                startAt: retry.startAt,
                endAt: retry.endAt,

                attemptStatus: 'not-started',
                attemptNumber: retry.number,

                reattempt: true,
                deadline: null
            }];
        }

        return [{

            ...pub,

            ...(a
                ? {
                    title: a.title || pub.title,

                    subjectName:
                        a.subjectName ?? pub.subjectName,

                    subjectCode:
                        a.subjectCode ?? pub.subjectCode,

                    sessionName:
                        a.sessionName ?? pub.sessionName,

                    instructions:
                        a.instructions ?? pub.instructions,

                    count:
                        a.paper?.length ?? pub.count,

                    duration:
                        a.duration ?? pub.duration,

                    marks: a.marks,
                    negative: a.negative,

                    warningLimit: a.warningLimit,
                    strict: a.strict,

                    hasSecret: !!(
                        a.accessSecretHash ??
                        e.legacyResumeSecretHash ??
                        e.secretHash
                    ),

                    ...(a.retryStartAt
                        ? {
                            startAt: a.retryStartAt,
                            endAt: a.retryEndAt
                        }
                        : {})
                }
                : {}),

            attemptStatus:
                a?.status || 'not-started',

            attemptNumber:
                a?.attemptNumber || 1,

            reattempt:
                (a?.attemptNumber || 1) > 1,

            deadline:
                a?.deadline || null
        }];
    });
}

/* =====================================================
   EXAM ATTEMPT HELPERS
===================================================== */

const attemptPublic = a => ({

    id: a.id,
    attemptNumber: a.attemptNumber || 1,
    examId: a.examId,
    title: a.title,
    status: a.status,
    deadline: a.deadline,
    serverNow: now(),

    warnings: a.warnings,
    warningLimit: a.warningLimit,
    strict: a.strict,

    questions:
        a.paper.map(publicQuestion),

    answers:
        a.answers || {},

    review:
        a.review || [],

    reason:
        a.reason || ''
});

function finalize(t, ref, a, reason) {

    if (a.status !== 'active') return a;

    const result = evaluate(
        a.paper,
        a.answers || {},
        a.marks,
        a.negative
    );

    const data = {

        ...result,

        attemptNumber:
            a.attemptNumber || 1,

        examId: a.examId,
        studentUid: a.studentUid,
        ownerUid: a.ownerUid,

        name: a.name,
        rollNumber: a.rollNumber,

        passPercentage:
            a.passPercentage,

        passed:
            result.percentage >= a.passPercentage,

        warnings: a.warnings,
        reason,

        submittedAt: now()
    };

    t.update(ref, {

        status: 'submitted',
        reason,

        submittedAt:
            data.submittedAt
    });

    t.set(
        c('results').doc(ref.id),
        data
    );

    return {
        ...a,
        status: 'submitted',
        reason
    };
}

/* =====================================================
   START EXAM
===================================================== */

async function start(u, d) {

    role(u, 'student');

    const examId = id(d.examId);

    const sessionKey =
        str(d.sessionKey, 128);

    const ref = c('exam_attempts')
        .doc(
            attemptId(examId, u.uid)
        );

    const assignmentRef =
        c('exam_assignments').doc(ref.id);

    const resultRef =
        c('results').doc(ref.id);

    const result = await db.runTransaction(async t => {

        const [eS, as, old, pS, profile] =
            await Promise.all([

                t.get(c('exams').doc(examId)),
                t.get(assignmentRef),
                t.get(ref),
                t.get(c('exam_papers').doc(examId)),
                t.get(c('users').doc(u.uid))
            ]);

        need(
            profile.exists &&
            profile.data().active === true &&
            !profile.data().deletionPending,
            'Student account is inactive.',
            'permission-denied'
        );

        need(
            eS.exists &&
            as.exists &&
            as.data().studentUid === u.uid,
            'Exam not assigned.',
            'permission-denied'
        );

        const e = eS.data();

        const previous = old.data();

        const retry = pendingRetry(as.data());

        const number =
            retry &&
            previous?.status === 'submitted'
                ? retry.number
                : previous?.attemptNumber || 1;

        need(
            (d.attemptNumber ?? 1) === number,
            'Attempt changed. Return to the dashboard and reopen the exam.',
            'failed-precondition'
        );

        const reopening = !!(
            retry &&
            previous?.status === 'submitted'
        );

        if (old.exists && !reopening) {

            const a = {
                id: old.id,
                ...previous
            };

            if (
                a.status === 'active' &&
                now() >= a.deadline
            ) {

                return finalize(
                    t,
                    ref,
                    a,
                    'time-expired'
                );
            }

            need(
                a.sessionHash === hash(sessionKey) ||
                a.sessionHash === null ||
                a.status === 'submitted',
                'Attempt is locked to another session. Contact faculty.',
                'failed-precondition'
            );

            if (
                a.status === 'active' &&
                a.sessionHash === null
            ) {

                const resumeSecret =
                    a.accessSecretHash ??
                    e.legacyResumeSecretHash ??
                    e.secretHash;

                need(
                    !resumeSecret ||
                    hash(String(d.secret || '')) === resumeSecret,
                    'Incorrect exam access code.',
                    'permission-denied'
                );

                t.update(ref, {
                    sessionHash: hash(sessionKey)
                });

                a.sessionHash =
                    hash(sessionKey);
            }

            return a;
        }

        const startAt = reopening
            ? retry.startAt
            : e.startAt;

        const endAt = reopening
            ? retry.endAt
            : e.endAt;

        need(
            e.status === 'published' &&
            now() >= startAt &&
            now() < endAt,
            'Exam is not available.',
            'failed-precondition'
        );

        need(
            !e.secretHash ||
            hash(String(d.secret || '')) === e.secretHash,
            'Incorrect exam access code.',
            'permission-denied'
        );

        need(
            pS.exists,
            'Exam paper unavailable.'
        );

        if (reopening) {

            checkRetryPaper(e);

            const oldResult =
                await t.get(resultRef);

            const archiveId =
                ref.id +
                '_' +
                (previous.attemptNumber || 1);

            t.create(
                c('exam_attempt_history')
                    .doc(archiveId),
                previous
            );

            if (oldResult.exists) {

                t.create(
                    c('result_history')
                        .doc(archiveId),
                    oldResult.data()
                );
            }

            t.delete(resultRef);

            t.update(assignmentRef, {

                retry: {
                    ...retry,
                    used: true,
                    usedAt: now()
                }
            });
        }

        const a = {

            examId,
            attemptNumber: number,

            ...(reopening
                ? {
                    retryStartAt: startAt,
                    retryEndAt: endAt
                }
                : {}),

            studentUid: u.uid,
            ownerUid: e.ownerUid,

            name: u.name,
            rollNumber: u.rollNumber,

            title: e.title,
            subjectName: e.subjectName,
            subjectCode: e.subjectCode,
            sessionName: e.sessionName,

            instructions:
                e.instructions || '',

            duration: e.duration,

            accessSecretHash:
                e.secretHash || '',

            sessionHash:
                hash(sessionKey),

            status: 'active',
            startedAt: now(),

            deadline: Math.min(
                endAt,
                now() + e.duration * 60000
            ),

            paper: buildPaper(
                pS.data().paper,
                e.count,
                e.randomQuestions,
                e.randomOptions
            ),

            answers: {},
            review: [],

            warnings: 0,
            warningLimit: e.warningLimit,
            strict: e.strict,

            marks: e.marks,
            negative: e.negative,

            passPercentage:
                e.passPercentage,

            lastSeen: now(),
            lastViolationAt: 0
        };

        if (reopening) {

            t.set(ref, a);

        } else {

            t.create(ref, a);
        }

        return {
            id: ref.id,
            ...a
        };
    });

    return attemptPublic(result);
}

/* =====================================================
   EXAM ACTIONS / ANTI-CHEATING
===================================================== */

async function attemptAction(u, d) {

    role(u, 'student');

    const ref = c('exam_attempts')
        .doc(
            attemptId(
                id(d.examId),
                u.uid
            )
        );

    return db.runTransaction(async t => {

        const s = await t.get(ref);

        need(
            s.exists,
            'Attempt not found.',
            'not-found'
        );

        const a = {
            id: s.id,
            ...s.data()
        };

        need(
            (d.attemptNumber ?? 1) ===
            (a.attemptNumber || 1),
            'Attempt changed. Reopen the exam.',
            'failed-precondition'
        );

        if (a.status === 'submitted') {

            return attemptPublic(a);
        }

        need(
            a.sessionHash ===
            hash(str(d.sessionKey, 128)),
            'Attempt locked to another session.',
            'permission-denied'
        );

        if (now() >= a.deadline) {

            return attemptPublic(
                finalize(
                    t,
                    ref,
                    a,
                    'time-expired'
                )
            );
        }

        if (d.action === 'submit') {

            return attemptPublic(
                finalize(
                    t,
                    ref,
                    a,
                    'student-submitted'
                )
            );
        }

        if (d.action === 'violation') {

            if (
                !a.strict ||
                now() - a.lastViolationAt < 2500
            ) {

                return attemptPublic(a);
            }

            const event = str(d.event, 80);

            const warnings =
                a.warnings + 1;

            t.set(
                c('security_logs').doc(),
                {
                    attemptId: a.id,
                    examId: a.examId,
                    studentUid: u.uid,
                    ownerUid: a.ownerUid,

                    attemptNumber:
                        a.attemptNumber || 1,

                    event,
                    warnings,
                    createdAt: now()
                }
            );

            a.warnings = warnings;
            a.lastViolationAt = now();

            t.update(ref, {
                warnings,
                lastViolationAt: a.lastViolationAt,
                lastSeen: now()
            });

            if (warnings >= a.warningLimit) {

                return attemptPublic(
                    finalize(
                        t,
                        ref,
                        a,
                        'warning-limit'
                    )
                );
            }

            return attemptPublic(a);
        }

        if (d.action === 'answer') {

            const q = a.paper.find(q =>
                q.id === d.questionId
            );

            need(q, 'Invalid question.');

            const answers = {
                ...a.answers
            };

            if (d.selected === null) {

                delete answers[q.id];

            } else {

                answers[q.id] =
                    integer(d.selected, 0, 3);
            }

            a.answers = answers;

            t.update(ref, {
                answers,
                lastSeen: now()
            });

        } else if (d.action === 'review') {

            need(
                a.paper.some(q =>
                    q.id === d.questionId
                ),
                'Invalid question.'
            );

            a.review = d.flag

                ? [
                    ...new Set([
                        ...a.review,
                        d.questionId
                    ])
                ]

                : a.review.filter(x =>
                    x !== d.questionId
                );

            t.update(ref, {
                review: a.review,
                lastSeen: now()
            });

        } else if (d.action === 'heartbeat') {

            t.update(ref, {
                lastSeen: now()
            });

        } else {

            need(
                d.action === 'state',
                'Unknown attempt action.'
            );
        }

        return attemptPublic(a);
    });
}

/* =====================================================
   LIVE MONITORING / ATTENDANCE
===================================================== */

async function monitor(u, d) {

    role(u, 'faculty');

    const e = await owned(
        'exams',
        d.id,
        u
    );

    const a = rows(
        await c('exam_attempts')
            .where('examId', '==', e.id)
            .limit(500)
            .get()
    );

    const studentIds = [
        ...new Set([
            ...e.studentIds,
            ...a.map(x => x.studentUid)
        ])
    ];

    if (!studentIds.length) return [];

    const [students, assignments] =
        await Promise.all([

            db.getAll(
                ...studentIds.map(x =>
                    c('users').doc(x)
                )
            ),

            db.getAll(
                ...studentIds.map(x =>
                    c('exam_assignments')
                        .doc(
                            attemptId(e.id, x)
                        )
                )
            )
        ]);

    const m = new Map(
        a.map(a => [
            a.studentUid,
            a
        ])
    );

    return students.map((s, i) => {

        const x = m.get(s.id);
        const p = s.data() || {};

        const retry =
            pendingRetry(assignments[i].data());

        const pending = !!(
            s.exists &&
            p.active &&
            retry &&
            x?.status === 'submitted'
        );

        return {

            examId: e.id,
            uid: s.id,

            name:
                p.name ||
                x?.name ||
                'Deleted student',

            rollNumber:
                p.rollNumber ||
                x?.rollNumber ||
                '',

            status:

                !s.exists && !x
                    ? 'account-deleted'

                    : pending && s.exists
                        ? 'not-started'

                        : x?.status || 'not-started',

            answered:
                pending
                    ? 0
                    : Object.keys(x?.answers || {}).length,

            total:
                pending
                    ? e.count
                    : x?.paper?.length ?? e.count,

            warnings:
                pending
                    ? 0
                    : x?.warnings || 0,

            lastSeen:
                pending
                    ? 0
                    : x?.lastSeen || 0,

            reason:
                pending
                    ? 'Reattempt allowed'
                    : x?.reason || '',

            attemptNumber:
                x?.attemptNumber || 1,

            retryPending: pending,

            retryStartAt:
                pending
                    ? retry.startAt
                    : null,

            retryEndAt:
                pending
                    ? retry.endAt
                    : null,

            canReattempt:
                s.exists &&
                p.active === true &&
                !pending &&
                x?.status === 'submitted' &&
                e.studentIds.includes(s.id) &&
                assignments[i].exists
        };
    });
}

/* =====================================================
   STUDENT REATTEMPT
===================================================== */

const pendingRetry = (
    assignment,
    at = now()
) =>

    assignment?.retry &&
    !assignment.retry.used &&
    assignment.retry.endAt > at

        ? assignment.retry
        : null;

function checkRetryPaper(e) {

    need(
        !e.answerKeyVisible,
        'Hide the answer key and select fresh questions before allowing a reattempt.',
        'failed-precondition'
    );

    const exposed = new Set(
        exposedQuestions(e)
    );

    need(
        !(e.questionIds || []).some(q =>
            exposed.has(q)
        ),
        'An answer key may already have been shared. Select fresh questions before allowing a reattempt.',
        'failed-precondition'
    );
}

async function allowReattempt(u, d) {

    role(u, 'faculty');

    const examId = id(d.id);
    const studentUid = id(d.studentUid);

    const key =
        attemptId(examId, studentUid);

    const startAt =
        integer(d.startAt, 1, 9e15);

    const endAt =
        integer(d.endAt, 1, 9e15);

    const reason =
        str(d.reason, 500);

    need(
        endAt > startAt &&
        endAt > now(),
        'Reattempt end time must follow start time and be in the future.'
    );

    const examRef =
        c('exams').doc(examId);

    const assignmentRef =
        c('exam_assignments').doc(key);

    const attemptRef =
        c('exam_attempts').doc(key);

    const logRef =
        c('activity_logs').doc();

    return db.runTransaction(async t => {

        const [es, as, ats, us] =
            await Promise.all([

                t.get(examRef),
                t.get(assignmentRef),
                t.get(attemptRef),
                t.get(
                    c('users').doc(studentUid)
                )
            ]);

        const e = es.data();
        const a = ats.data();
        const assignment = as.data();

        need(
            es.exists &&
            e.ownerUid === u.uid,
            'Not your exam.',
            'permission-denied'
        );

        need(
            e.status === 'published',
            'Only published exams support reattempts.',
            'failed-precondition'
        );

        need(
            as.exists &&
            assignment.studentUid === studentUid &&
            assignment.examId === examId &&
            assignment.ownerUid === u.uid &&
            e.studentIds.includes(studentUid),
            'Student is not assigned to this exam.',
            'failed-precondition'
        );

        need(
            us.exists &&
            us.data().active === true &&
            us.data().role === 'student',
            'Student account is inactive.',
            'failed-precondition'
        );

        need(
            ats.exists &&
            a.status === 'submitted',
            'Only submitted attempts can be reopened. For active attempts, submit or wait for expiry first.',
            'failed-precondition'
        );

        need(
            !pendingRetry(assignment),
            'A reattempt is already available or scheduled for this student.',
            'failed-precondition'
        );

        need(
            (a.attemptNumber || 1) === d.attemptNumber,
            'Attempt changed. Refresh the attendance table.',
            'failed-precondition'
        );

        checkRetryPaper(e);

        const retry = {

            number:
                (a.attemptNumber || 1) + 1,

            startAt,
            endAt,
            reason,

            grantedAt: now(),
            grantedBy: u.uid,

            used: false
        };

        t.update(assignmentRef, {
            retry
        });

        t.update(examRef, {

            updatedAt: Math.max(
                now(),
                (e.updatedAt || 0) + 1
            )
        });

        t.set(logRef, {

            actorUid: u.uid,
            actorName: u.name,

            action: 'allowReattempt',

            target: key,

            examId,
            studentUid,

            attemptNumber:
                retry.number,

            startAt,
            endAt,
            reason,

            createdAt: now()
        });

        return {
            ok: true,
            attemptNumber: retry.number
        };
    });
}

/* =====================================================
   FACULTY EXAM CONTROL
===================================================== */

async function facultyControl(u, d) {

    role(u, 'faculty');

    const e = await owned(
        'exams',
        d.id,
        u
    );

    const ref = c('exam_attempts')
        .doc(
            attemptId(
                e.id,
                id(d.studentUid)
            )
        );

    await db.runTransaction(async t => {

        const s = await t.get(ref);

        need(
            s.exists &&
            s.data().status === 'active',
            'Active attempt required.'
        );

        const a = s.data();

        if (d.action === 'force') {

            finalize(
                t,
                ref,
                a,
                'faculty-submitted'
            );

        } else if (d.action === 'unlock') {

            t.update(ref, {
                sessionHash: null
            });

        } else if (d.action === 'extend') {

            const minutes =
                integer(d.minutes, 1, 60);

            need(
                now() < a.deadline,
                'Attempt expired.'
            );

            t.update(ref, {

                deadline:
                    a.deadline +
                    minutes * 60000
            });

        } else {

            fail('Unknown control.');
        }
    });

    await audit(
        u,
        'attempt ' + d.action,
        ref.id
    );

    return {
        ok: true
    };
}

/* =====================================================
   PUBLISH / HIDE RESULTS
===================================================== */

async function release(u, d) {

    role(u, 'faculty');

    const ref =
        c('exams').doc(id(d.id));

    await db.runTransaction(async t => {

        const snap = await t.get(ref);
        const e = snap.data();

        need(
            snap.exists &&
            e.ownerUid === u.uid,
            'Not your exam.',
            'permission-denied'
        );

        need(
            e.status === 'published',
            'Publish exam first.'
        );

        const [active, assignments] =
            await Promise.all([

                t.get(
                    attemptsForExam(ref.id)
                ),

                t.get(
                    c('exam_assignments')
                        .where('examId', '==', ref.id)
                )
            ]);

        need(
            !assignments.docs.some(s =>
                pendingRetry(s.data())
            ),
            'Wait until pending reattempt windows close before changing result visibility.',
            'failed-precondition'
        );

        need(
            now() >= e.endAt &&
            !active.docs.some(s =>
                s.data().status === 'active'
            ),
            'Wait until exam window ends and all attempts are finalized.'
        );

        const resultsPublished =
            d.resultsPublished === true;

        const answerKeyVisible =
            resultsPublished &&
            d.answerKeyVisible === true;

        const exposed =
            exposedQuestions(e);

        if (answerKeyVisible) {

            for (const q of e.questionIds || []) {

                exposed.push(q);
            }

            for (const doc of active.docs) {

                for (
                    const q of doc.data().paper || []
                ) {

                    exposed.push(q.id);
                }
            }
        }

        t.update(ref, {

            resultsPublished,
            answerKeyVisible,

            exposedQuestionIds:
                [...new Set(exposed)],

            resultsEverPublished:
                resultsLocked(e) ||
                resultsPublished,

            updatedAt: now()
        });
    });

    return {
        ok: true
    };
}

/* =====================================================
   RESULTS & ANALYTICS
===================================================== */

async function results(u, d) {

    if (u.role === 'faculty') {

        const e = await owned(
            'exams',
            d.id,
            u
        );

        return rows(
            await c('results')
                .where('examId', '==', e.id)
                .limit(500)
                .get()
        );
    }

    role(u, 'student');

    const rs = rows(
        await c('results')
            .where('studentUid', '==', u.uid)
            .limit(2000)
            .get()
    );

    if (!rs.length) return [];

    const ex = await db.getAll(
        ...rs.map(x =>
            c('exams').doc(x.examId)
        )
    );

    return rs.flatMap((r, i) =>

        ex[i].exists &&
        ex[i].data().resultsPublished

            ? [{
                ...r,

                title:
                    ex[i].data().title,

                answerKeyVisible:
                    ex[i].data().answerKeyVisible
            }]

            : []
    );
}

async function resultDetail(u, d) {

    const e = await get(
        'exams',
        d.examId
    );

    let uid = u.uid;

    if (u.role === 'faculty') {

        need(
            e.ownerUid === u.uid,
            'Not your exam.',
            'permission-denied'
        );

        uid = id(d.studentUid);

    } else {

        role(u, 'student');

        need(
            e.resultsPublished &&
            e.answerKeyVisible,
            'Answer key is not published.',
            'permission-denied'
        );
    }

    const a = await get(
        'exam_attempts',
        attemptId(e.id, uid)
    );

    need(
        a.status === 'submitted',
        'Not submitted.'
    );

    return a.paper.map(q => ({
        ...q,

        selected:
            a.answers[q.id] ?? null
    }));
}

/* =====================================================
   PUSH NOTIFICATIONS
===================================================== */

async function sendNotification(u, d) {

    role(u, 'superadmin', 'faculty');

    const title = str(d.title, 120);
    const message = str(d.message, 1500);

    let people = u.role === 'faculty'

        ? await eligible(u)

        : await allList('users');

    people = people.filter(p =>
        p.active &&
        p.id !== u.uid
    );

    if (d.collegeId) {

        people = people.filter(p =>
            p.collegeId === d.collegeId
        );
    }

    if (d.departmentId) {

        people = people.filter(p =>
            p.departmentId === d.departmentId
        );
    }

    if (d.semesterId) {

        people = people.filter(p =>
            p.semesterId === d.semesterId
        );
    }

    if (d.section) {

        people = people.filter(p =>

            String(p.section || '').toLowerCase() ===

            String(d.section).toLowerCase()
        );
    }

    if (d.targetRole) {

        people = people.filter(p =>
            p.role === d.targetRole
        );
    }

    if (d.examId) {

        const e = await owned(
            'exams',
            d.examId,
            u
        );

        people = people.filter(p =>
            e.studentIds.includes(p.id)
        );
    }

    if (d.studentIds?.length) {

        const selected = new Set(
            d.studentIds.map(id)
        );

        people = people.filter(p =>
            selected.has(p.id)
        );
    }

    need(
        people.length > 0,
        'No eligible recipients.'
    );

    const ref =
        c('notifications').doc();

    const payload = {

        title,
        message,

        ownerUid: u.uid,
        sender: u.name,

        createdAt: now(),

        examId: opt(d.examId, 128),

        priority:
            d.priority === 'urgent'
                ? 'urgent'
                : 'normal',

        recipientCount:
            people.length
    };

    await ref.set(payload);

    for (
        let i = 0;
        i < people.length;
        i += 400
    ) {

        const b = db.batch();

        for (
            const p of people.slice(i, i + 400)
        ) {

            b.set(
                c('inboxes')
                    .doc(p.id)
                    .collection('items')
                    .doc(ref.id),
                {
                    ...payload,
                    read: false
                }
            );
        }

        await b.commit();
    }

    const emailQueued=await queueEmailSafe('notification:'+ref.id,people,'New announcement');
    let sent = 0;
    let tokens = [];

    for (const p of people) {

        const ts = await c('device_tokens')
            .where('uid', '==', p.id)
            .get();

        tokens.push(
            ...ts.docs.map(x => ({
                ref: x.ref,
                token: x.data().token
            }))
        );
    }

    for (
        let i = 0;
        i < tokens.length;
        i += 500
    ) {

        const chunk =
            tokens.slice(i, i + 500);

        try {

            const response =
                await getMessaging()
                    .sendEachForMulticast({

                        tokens:
                            chunk.map(x => x.token),

                        notification: {

                            title:
                                'TTEP notification',

                            body:
                                'Open TTEP to view your announcement.'
                        },

                        data: {
                            notificationId: ref.id
                        },

                        android: {

                            priority:
                                payload.priority === 'urgent'
                                    ? 'high'
                                    : 'normal',

                            notification: {

                                channelId:
                                    'ttep_announcements',

                                sound: 'default',

                                defaultVibrateTimings:
                                    true,

                                visibility: 'private'
                            }
                        },

                        webpush: {
                            fcmOptions: {
                                link: '/'
                            }
                        }
                    });

            sent += response.successCount;

            await Promise.all(

                response.responses.map((r, j) =>

                    r.error?.code ===
                        'messaging/registration-token-not-registered'

                        ? chunk[j].ref.delete()

                        : null
                )
            );

        } catch (e) {

            console.warn(
                'Push delivery failed',
                e.code
            );
        }
    }

    return {recipients:people.length,pushSent:sent,emailQueued};
}

async function notificationRead(u, d) {

    const r = c('inboxes')
        .doc(u.uid)
        .collection('items')
        .doc(id(d.id));

    await r.update({
        read: true,
        readAt: now()
    });

    return {
        ok: true
    };
}

async function token(u, d) {

    const value =
        str(d.token, 4096);

    const ref =
        c('device_tokens')
            .doc(hash(value));

    await db.runTransaction(async t => {

        const [s, profile] =
            await Promise.all([
                t.get(ref),
                t.get(
                    c('users').doc(u.uid)
                )
            ]);

        if (d.remove) {

            if (
                s.exists &&
                s.data().uid === u.uid
            ) {

                t.delete(ref);
            }

        } else {

            need(
                profile.exists &&
                profile.data().active === true &&
                !profile.data().deletionPending,
                'Account is inactive.',
                'permission-denied'
            );

            t.set(ref, {
                uid: u.uid,
                token: value,

                platform:
                    opt(d.platform, 30),

                updatedAt: now()
            });
        }
    });

    return {
        ok: true
    };
}

/* =====================================================
   LIST DATA - MULTIPLE DEPARTMENT SUPPORT
===================================================== */

async function list(u, d) {

    const name = d.kind;

    if (
        [
            'colleges',
            'departments',
            'semesters'
        ].includes(name)
    ) {

        let r = await allList(name);

        if (u.role !== 'superadmin') {

            const departmentIds =
                assignedDepartmentIds(u);

            r = r.filter(x => {

                if (!x.active) return false;

                if (name === 'colleges') {

                    return x.id === u.collegeId;
                }

                if (name === 'departments') {

                    return (

                        x.collegeId === u.collegeId &&

                        departmentIds.includes(x.id)
                    );
                }

                return (

                    (
                        !x.collegeId ||
                        x.collegeId === u.collegeId
                    ) &&

                    departmentIds.includes(
                        x.departmentId
                    )
                );
            });
        }

        return r;
    }

    if (name === 'users') {

        role(u, 'superadmin');

        return rows(await c('users').get())
            .map(x => ({
                ...cleanUser(x),
                id: x.id
            }));
    }

    if (name === 'students') {

        role(u, 'faculty');

        return (await eligible(u))
            .map(x => ({
                ...cleanUser(x),
                id: x.id
            }));
    }

    if (name === 'activity_logs') {

        role(u, 'superadmin');

        return rows(
            await c(name)
                .orderBy('createdAt', 'desc')
                .limit(200)
                .get()
        );
    }

    if (
        [
            'courses',
            'subjects',
            'exam_sessions',
            'exams',
            'notifications',
            'security_logs'
        ].includes(name)
    ) {

        role(u, 'faculty', 'superadmin');

        if (u.role === 'superadmin') {

            need(
                name === 'notifications',
                'Access denied.',
                'permission-denied'
            );
        }

        const r = await ownList(name, u);

        if (name === 'exams') {

            return r.map(({

                secretHash,
                legacyResumeSecretHash,
                exposedQuestionIds,

                ...x

            }) => ({

                ...x,

                hasSecret:
                    !!secretHash
            }));
        }

        return r;
    }

    fail('Invalid list.');
}

/* =====================================================
   REGISTER API ACTIONS
===================================================== */

/* Academic resources, app releases, marks, performance and account security. */
const extensionTypes=['notes','career','vacancy','training','internship','app'];
const fileTypes={pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',txt:'text/plain',apk:'application/vnd.android.package-archive',ipa:'application/octet-stream'};
const fileLimit=type=>type==='app'?150*1024*1024:20*1024*1024;
const extensionLink=value=>{if(!value)return '';const link=str(value,2000);let url;try{url=new URL(link);}catch{fail('Enter a valid HTTPS link.');}need(url.protocol==='https:'&&!url.username&&!url.password,'Only HTTPS links are accepted.');return url.href;};
const resourcePath=(owner,key)=>`ttep_uploads/${owner}/${key}/file`;
async function changeInitialPassword(u,d,request){
    role(u,'student','faculty');need(u.mustChangePassword===true,'Password change is not required.','failed-precondition');
    const authenticatedAt=Number(request.auth?.token?.auth_time||0)*1000;
    need(authenticatedAt>0&&now()-authenticatedAt<5*60*1000,'Sign in again before changing your password.','failed-precondition');
    const password=d.password;need(typeof password==='string'&&password.length>=8&&password.length<=128,'Use a new password of 8–128 characters.');
    await auth.updateUser(u.uid,{password});
    await c('users').doc(u.uid).update({mustChangePassword:false,passwordChangedAt:now(),updatedAt:now()});
    return {ok:true};
}
async function requirePasswordChange(u,d){
    role(u,'superadmin');const ref=c('users').doc(id(d.id));
    await db.runTransaction(async t=>{const s=await t.get(ref);need(s.exists&&['faculty','student'].includes(s.data().role)&&!s.data().deletionPending,'Invalid account.');
        if(s.data().role==='student'){const attempts=await t.get(c('exam_attempts').where('studentUid','==',ref.id).where('status','==','active').limit(1));need(attempts.empty,'Student has an active exam.','failed-precondition');}
        t.update(ref,{mustChangePassword:true,updatedAt:now()});});
    await audit(u,'requirePasswordChange',ref.id);return {ok:true};
}
// Course records are faculty-owned; student profiles only have department + semester.
async function extensionScope(u,d,{marks=false}={}){
    role(u,'faculty');const departmentId=id(d.departmentId);need(facultyScope(u,departmentId),'Department not assigned.','permission-denied');
    const dept=await get('departments',departmentId);need(dept.active===true&&dept.collegeId===u.collegeId,'Invalid department.');
    const courseId=d.courseId?id(d.courseId):'',semesterId=d.semesterId?id(d.semesterId):'',sessionId=d.sessionId?id(d.sessionId):'';
    const course=courseId?await owned('courses',courseId,u):null;
    const sem=semesterId?await get('semesters',semesterId):null;
    const session=sessionId?await owned('exam_sessions',sessionId,u):null;
    need(!course||(course.active&&course.collegeId===u.collegeId&&course.departmentId===departmentId),'Invalid course.');
    need(!sem||(sem.active&&sem.departmentId===departmentId&&(!sem.collegeId||sem.collegeId===u.collegeId)),'Invalid semester.');
    need(!session||(session.active&&session.collegeId===u.collegeId&&session.departmentId===departmentId&&(!session.courseId||session.courseId===courseId)&&(!session.semesterId||session.semesterId===semesterId)),'Invalid examination session.');
    const academicYear=session?String(session.academicYear||''):opt(d.academicYear,30);
    if(d.academicYear&&session)need(d.academicYear===academicYear,'Academic year does not match the session.');
    if(marks)need(courseId&&semesterId&&sessionId&&academicYear,'Select department, course, semester and academic session.');
    return {collegeId:u.collegeId,departmentId,departmentName:dept.name||departmentId,courseId,courseName:course?.name||'',semesterId,semesterName:sem?.name||'',sessionId,sessionName:session?.name||'',academicYear};
}
async function extensionAudience(u,scope){
    let students=rows(await c('users').where('collegeId','==',u.collegeId).where('departmentId','==',scope.departmentId).get()).filter(s=>s.role==='student'&&s.active===true&&(!scope.semesterId||s.semesterId===scope.semesterId)&&!s.deletionPending);
    if(scope.sessionId||scope.academicYear||scope.courseId){
        // Target course/session/year using explicit published exam assignments, never assume enrollment.
        const sessions=rows(await c('exam_sessions').where('ownerUid','==',u.uid).where('departmentId','==',scope.departmentId).get());
        const sessionIds=new Set(sessions.filter(s=>s.departmentId===scope.departmentId&&(!scope.sessionId||s.id===scope.sessionId)&&(!scope.academicYear||s.academicYear===scope.academicYear)&&(!scope.courseId||!s.courseId||s.courseId===scope.courseId)&&(!scope.semesterId||!s.semesterId||s.semesterId===scope.semesterId)).map(s=>s.id));
        const exams=rows(await c('exams').where('ownerUid','==',u.uid).where('departmentId','==',scope.departmentId).get()).filter(e=>e.status==='published'&&sessionIds.has(e.sessionId)&&(!scope.semesterId||e.semesterId===scope.semesterId));
        const subjects=scope.courseId?new Map(rows(await c('subjects').where('ownerUid','==',u.uid).where('departmentId','==',scope.departmentId).get()).map(s=>[s.id,s])):null;
        const ids=new Set(exams.filter(e=>!subjects||e.courseId===scope.courseId||subjects.get(e.subjectId)?.courseId===scope.courseId).flatMap(e=>e.studentIds||[]));
        students=students.filter(s=>ids.has(s.id));
    }
    return students;
}
function canReadResource(u,p){
    if(p.ownerUid===u.uid&&(u.role==='superadmin'||u.role==='faculty'))return true;
    if(p.status!=='published')return false;
    if(p.type==='app')return ['student','faculty'].includes(u.role);
    return u.role==='student'&&u.collegeId===p.collegeId&&u.departmentId===p.departmentId&&(!p.semesterId||u.semesterId===p.semesterId)&&Array.isArray(p.recipientUids)&&p.recipientUids.includes(u.uid);
}
function resourcePublic(p,u){const {recipientUids,...rest}=p;return {...rest,recipientCount:recipientUids?.length||0,canManage:p.ownerUid===u.uid};}
async function resourceDraft(u,d){
    const type=str(d.type,20);need(extensionTypes.includes(type),'Invalid resource type.');role(u,type==='app'?'superadmin':'faculty');
    const scope=type==='app'?{}:await extensionScope(u,d);
    const platform=type==='app'?str(d.platform,12):'';if(type==='app')need(['android','ios'].includes(platform),'Select Android or iOS.');
    const fileName=d.fileName?str(d.fileName,200):'';const ext=fileName?fileName.split('.').pop().toLowerCase():'';
    const link=extensionLink(d.link);const description=opt(d.description,4000);
    if(fileName){need(type==='app'?(platform==='android'?ext==='apk':ext==='ipa'):['pdf','docx','pptx','xlsx','txt'].includes(ext),'Unsupported file type.');}
    if(type==='notes')need(fileName||link,'Add a notes file or link.');
    if(type==='app')need(platform==='android'?ext==='apk':(ext==='ipa'||link),'Upload an APK for Android, or an IPA / installation link for iOS.');
    if(type!=='notes'&&type!=='app')need(description||link||fileName,'Add details or a link.');
    const ref=c('resources').doc();const record={ownerUid:u.uid,ownerName:u.name,type,title:str(d.title),description,link,platform,version:type==='app'?str(d.version,40):'',...scope,fileName,contentType:fileName?fileTypes[ext]:'',filePath:fileName?resourcePath(u.uid,ref.id):'',maxBytes:fileLimit(type),status:'draft',recipientUids:[],createdAt:now(),updatedAt:now()};
    await ref.set(record);return {id:ref.id,filePath:record.filePath,contentType:record.contentType,maxBytes:record.maxBytes};
}
async function resourceList(u,d){
    role(u,'faculty','student','superadmin');const apps=d.apps===true;let list;
    if(u.role==='student'||(apps&&u.role==='faculty'))list=rows(await (apps?c('resources').where('type','==','app'):c('resources').where('collegeId','==',u.collegeId).where('departmentId','==',u.departmentId)).where('status','==','published').get());
    else list=rows(await c('resources').where('ownerUid','==',u.uid).get());
    return list.filter(p=>(p.type==='app')===apps&&canReadResource(u,p)).sort((a,b)=>(b.publishedAt||b.createdAt)-(a.publishedAt||a.createdAt)).map(p=>resourcePublic(p,u));
}
async function resourcePublish(u,d){
    const p=await owned('resources',d.id,u);role(u,p.type==='app'?'superadmin':'faculty');
    need(['draft','hidden'].includes(p.status),'Resource already published.');
    if(p.filePath){const {getStorage}=require('firebase-admin/storage');let meta;try{[meta]=await getStorage().bucket(process.env.TTEP_STORAGE_BUCKET||undefined).file(p.filePath).getMetadata();}catch(e){if(Number(e.code)===404)fail('Upload the file before publishing.','failed-precondition');throw e;}
        need(Number(meta.size)>0&&Number(meta.size)<=p.maxBytes&&meta.contentType===p.contentType,'Uploaded file does not match the allowed size/type.');}
    const scope=p.type==='app'?{}:await extensionScope(u,p);
    const people=p.type==='app'?[]:await extensionAudience(u,scope);
    need(p.type==='app'||people.length>0,'No eligible students for this selection. For course/session/year targeting, publish and assign an exam first, or target the department/semester.');
    const recipientUids=people.map(s=>s.id);need(Buffer.byteLength(JSON.stringify(recipientUids))<600000,'Too many recipients; narrow the audience.');const stamp=now();const ref=c('resources').doc(p.id);
    await db.runTransaction(async t=>{const s=await t.get(ref);need(s.exists&&s.data().ownerUid===u.uid&&s.data().status===p.status,'Resource changed. Refresh.','failed-precondition');t.update(ref,{...scope,status:'published',recipientUids,publishedAt:stamp,updatedAt:stamp});});
    const emailPeople=p.type==='app'?(d.notify===true?rows(await c('users').get()).filter(x=>x.active===true&&!x.deletionPending&&['faculty','student'].includes(x.role)):[]):people;
    const emailQueued=await queueEmailSafe('resource:'+p.id+':'+stamp,emailPeople,p.type==='app'?'New app release':'New academic resource');
    await audit(u,'publishResource',p.id);return {ok:true,recipients:people.length,emailQueued};
}
async function resourceHide(u,d){const p=await owned('resources',d.id,u);role(u,p.type==='app'?'superadmin':'faculty');need(p.status==='published','Resource is not published.');await c('resources').doc(p.id).update({status:'hidden',updatedAt:now()});await audit(u,'hideResource',p.id);return {ok:true};}
async function marksCohort(u,scope){return rows(await c('users').where('collegeId','==',u.collegeId).where('departmentId','==',scope.departmentId).where('semesterId','==',scope.semesterId).get()).filter(s=>s.role==='student'&&s.active===true&&!s.deletionPending);}
// The batch is independent of a quiz/CT session. Existing session-linked sheets remain readable.
async function marksScope(u,d){
    const scope=await extensionScope(u,d);
    need(scope.courseId&&scope.semesterId&&scope.academicYear,'Select department, course, semester and academic year.');
    return scope;
}
async function marksOverview(u,d){
    const scope=await marksScope(u,{...d,sessionId:''});
    const students=await marksCohort(u,scope);
    const matches=s=>s.ownerUid===u.uid&&s.collegeId===u.collegeId&&s.departmentId===scope.departmentId&&s.courseId===scope.courseId&&s.semesterId===scope.semesterId;
    const [rawSheets,rawExams,sessions,subjects,results]=await Promise.all([
        c('marks_sheets').where('ownerUid','==',u.uid).get().then(rows),
        c('exams').where('ownerUid','==',u.uid).get().then(rows),
        c('exam_sessions').where('ownerUid','==',u.uid).get().then(rows),
        c('subjects').where('ownerUid','==',u.uid).get().then(rows),
        c('results').where('ownerUid','==',u.uid).get().then(rows)
    ]);
    const bySession=new Map(sessions.map(s=>[s.id,s])),bySubject=new Map(subjects.map(s=>[s.id,s]));
    const sheets=rawSheets.filter(s=>matches(s)&&s.academicYear===scope.academicYear).map(s=>({...s,source:'Uploaded marks'}));
    const exams=rawExams.filter(e=>{
        const session=bySession.get(e.sessionId),subject=bySubject.get(e.subjectId);
        const courseId=e.courseId||subject?.courseId;
        return e.status==='published'&&matches({...e,courseId})&&session?.ownerUid===u.uid&&session.collegeId===u.collegeId&&session.academicYear===scope.academicYear;
    });
    const byExam=new Map(),currentUids=new Set(students.map(s=>s.id));
    // Old online result records lack an immutable cohort snapshot; only current roster
    // students can be attributed safely when a published exam's scope has been edited.
    for(const r of results){if(!currentUids.has(r.studentUid))continue;if(!byExam.has(r.examId))byExam.set(r.examId,[]);byExam.get(r.examId).push(r);}
    const online=exams.map(e=>({id:'online_'+e.id,source:'Online exam',title:e.title,subjectName:e.subjectName||bySubject.get(e.subjectId)?.name||'',subjectCode:e.subjectCode||bySubject.get(e.subjectId)?.code||'',sessionName:e.sessionName||bySession.get(e.sessionId)?.name||'',published:e.resultsPublished===true,total:Number.isFinite(e.count*e.marks)?e.count*e.marks:null,entries:(byExam.get(e.id)||[]).filter(r=>typeof r.studentUid==='string'&&Number.isFinite(r.score)&&Number.isFinite(r.total)&&r.total>0).map(r=>({uid:r.studentUid,name:r.name||'',rollNumber:r.rollNumber||'',score:r.score,total:r.total}))}));
    const roster=students.map(s=>({id:s.id,name:s.name,rollNumber:s.rollNumber,section:s.section||''})).sort((a,b)=>String(a.rollNumber).localeCompare(String(b.rollNumber)));
    return {scope,students:roster,sheets:sheets.sort((a,b)=>a.title.localeCompare(b.title,undefined,{numeric:true})),online:online.sort((a,b)=>a.title.localeCompare(b.title,undefined,{numeric:true}))};
}
async function marksImport(u,d){
    const scope=await marksScope(u,d);const subject=await owned('subjects',d.subjectId,u);
    need(subject.active&&subject.collegeId===u.collegeId&&subject.departmentId===scope.departmentId&&subject.courseId===scope.courseId&&subject.semesterId===scope.semesterId,'Subject does not match selected scope.');
    const title=str(d.title,100),total=num(d.total,0.01,10000),passPercentage=num(d.passPercentage??40,0,100);
    need(Array.isArray(d.rows)&&d.rows.length>0&&d.rows.length<=2000,'Import 1–2000 marks rows.');
    const students=await marksCohort(u,scope),byRoll=new Map(students.map(s=>[s.rollNumber,s]));const seen=new Set();
    const entries=d.rows.map((r,i)=>{const roll=String(r.rollNumber??'').trim();need(/^\d{13}$/.test(roll),`Row ${i+2}: invalid roll number.`);const s=byRoll.get(roll);need(s,`Row ${i+2}: student not in selected cohort.`);need(!seen.has(roll),`Row ${i+2}: duplicate roll number.`);seen.add(roll);need(r.marks!==''&&r.marks!==null&&r.marks!==undefined&&(typeof r.marks==='number'||typeof r.marks==='string'&&r.marks.trim()!==''),`Row ${i+2}: marks required.`);const score=num(r.marks,0,total);return {uid:s.id,rollNumber:roll,name:s.name,score,total,percentage:Math.round(score/total*10000)/100,passed:score/total*100>=passPercentage};});
    const key=hash(JSON.stringify([u.uid,scope.departmentId,scope.courseId,scope.semesterId,scope.sessionId||('year:'+scope.academicYear),subject.id,title.toLowerCase()]));
    const ref=c('marks_sheets').doc(key);const stamp=now();const published=d.published===true;
    const sheet={...scope,ownerUid:u.uid,subjectId:subject.id,subjectName:subject.name,subjectCode:subject.code||'',title,total,passPercentage,published,entries,studentUids:entries.map(r=>r.uid),updatedAt:stamp};need(Buffer.byteLength(JSON.stringify(sheet))<800000,'Marks sheet too large.');
    await db.runTransaction(async t=>{const old=await t.get(ref);need(!old.exists||d.replace===true,'Assessment already exists. Enable replace to update it.','already-exists');t.set(ref,{...sheet,createdAt:old.data()?.createdAt||stamp});});
    const people=published?students.filter(s=>entries.some(r=>r.uid===s.id)):[];const emailQueued=await queueEmailSafe('marks:'+key+':'+stamp,people,'New assessment marks');await audit(u,'importMarks',key);return {ok:true,count:entries.length,emailQueued};
}
async function marksVisibility(u,d){role(u,'faculty');const sheet=await owned('marks_sheets',d.id,u);await marksScope(u,sheet);const stamp=now();await c('marks_sheets').doc(sheet.id).update({published:d.published===true,updatedAt:stamp});const people=d.published===true?(await marksCohort(u,sheet)).filter(s=>sheet.entries.some(r=>r.uid===s.id)):[];const emailQueued=await queueEmailSafe('marks:'+sheet.id+':'+stamp,people,'New assessment marks');await audit(u,'marksVisibility',sheet.id);return {ok:true,emailQueued};}
async function performance(u,d){
    role(u,'faculty','student');const uid=u.role==='student'?u.uid:id(d.studentUid);let person=u;
    if(u.role==='faculty'){person=await get('users',uid);need(person.role==='student'&&person.active===true&&!person.deletionPending&&person.collegeId===u.collegeId&&facultyScope(u,person.departmentId),'Student outside assigned departments.','permission-denied');}
    const all=rows(await c('results').where('studentUid','==',uid).get()).filter(r=>u.role==='student'||r.ownerUid===u.uid);
    const ex=all.length?await db.getAll(...all.map(r=>c('exams').doc(r.examId))):[];
    const exams=all.flatMap((r,i)=>{const e=ex[i].data();if(!e||(u.role==='student'?!e.resultsPublished:e.ownerUid!==u.uid))return [];return [{id:r.id,source:'Online exam',title:e.title,subject:e.subjectName,score:r.score,total:r.total,percentage:r.percentage,passed:r.passed===true,date:r.submittedAt||0}];});
    const sheets=rows(await c('marks_sheets').where('studentUids','array-contains',uid).get()).filter(s=>u.role==='student'||s.ownerUid===u.uid);
    const marks=sheets.flatMap(s=>{if(u.role==='student'&&!s.published)return [];const r=s.entries?.find(x=>x.uid===uid);return r?[{id:s.id,source:'Uploaded marks',title:s.title,subject:s.subjectName,score:r.score,total:r.total,percentage:r.percentage,passed:r.passed===true,date:s.updatedAt||0}]:[];});
    return {name:person.name,rollNumber:person.rollNumber||'',records:[...exams,...marks].sort((a,b)=>a.date-b.date)};
}
// Email outbox: never include marks, private file links, temporary passwords or recipient lists.
async function queueEmailSafe(event,people,subject){
    let count=0;try{for(let i=0;i<people.length;i+=400){const batch=db.batch();const group=people.slice(i,i+400).filter(p=>p.email&&p.id);for(const p of group)batch.set(c('email_outbox').doc(hash(event+':'+p.id)),{uid:p.id,subject,status:'pending',attempts:0,nextAt:now(),createdAt:now()});await batch.commit();count+=group.length;}}catch(e){console.error('TTEP email queue failed',{code:String(e?.code||'unknown')});return {count,error:true};}return {count,error:false};
}
exports.ttepDeliverEmail=onSchedule({region,schedule:'every 5 minutes',timeoutSeconds:120,secrets:['TTEP_BREVO_API_KEY']},async()=>{
    const key=process.env.TTEP_BREVO_API_KEY,from=process.env.TTEP_EMAIL_FROM;
    if(!key||!from){console.warn('TTEP email sender not configured');return;}
    const jobs=await c('email_outbox').where('status','==','pending').where('nextAt','<=',now()).limit(40).get();
    for(let i=0;i<jobs.docs.length;i+=5)await Promise.all(jobs.docs.slice(i,i+5).map(async j=>{
        const job=await db.runTransaction(async t=>{const s=await t.get(j.ref),x=s.data();if(!s.exists||x.status!=='pending'||x.nextAt>now())return null;t.update(j.ref,{nextAt:now()+180000,attempts:(x.attempts||0)+1});return {...x,attempts:(x.attempts||0)+1};});if(!job)return;
        try{const s=await c('users').doc(job.uid).get(),p=s.data();if(!s.exists||!p.active||p.deletionPending||!p.email){await j.ref.update({status:'cancelled',finishedAt:now()});return;}
            const response=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':key,'Content-Type':'application/json','accept':'application/json'},body:JSON.stringify({sender:{name:'TTEP Exam Portal',email:from},to:[{email:p.email}],subject:'TTEP | '+job.subject,textContent:'A new update is available in your TTEP account. Sign in to view it: https://ttepportal.vercel.app/'}),signal:AbortSignal.timeout(8000)});
            if(!response.ok)throw Error('Provider status '+response.status);await j.ref.update({status:'sent',finishedAt:now()});
        }catch(e){await j.ref.update({status:job.attempts>=5?'failed':'pending',nextAt:now()+Math.min(3600000,60000*2**job.attempts),lastError:'Email delivery failed'});}
    }));
});
async function emailStatus(u){role(u,'superadmin');return rows(await c('email_outbox').orderBy('createdAt','desc').limit(200).get()).map(({id,subject,status,attempts,createdAt,finishedAt})=>({id,subject,status,attempts,createdAt,finishedAt:finishedAt||0}));}
async function emailRetry(u,d){role(u,'superadmin');const ref=c('email_outbox').doc(id(d.id));await db.runTransaction(async t=>{const snap=await t.get(ref);need(snap.exists&&snap.data().status==='failed','Only failed emails can be retried.');t.update(ref,{status:'pending',attempts:0,nextAt:now()});});return {ok:true};}
async function deleteFaculty(u,d){
    role(u,'superadmin');const uid=id(d.id),ref=c('users').doc(uid);need(uid!==u.uid&&d.confirmSharedAuth===true,'Confirm deletion of the shared authentication account.');
    await db.runTransaction(async t=>{const s=await t.get(ref),p=s.data();need(s.exists&&p.role==='faculty'&&typeof p.email==='string'&&p.email.length>0&&d.confirmation===p.email,'Faculty confirmation does not match.');
        const [exams,attempts,assignments]=await Promise.all([t.get(c('exams').where('ownerUid','==',uid)),t.get(c('exam_attempts').where('ownerUid','==',uid).where('status','==','active').limit(1)),t.get(c('exam_assignments').where('ownerUid','==',uid))]);
        need(attempts.empty&&!exams.docs.some(x=>x.data().status==='published'&&x.data().endAt>now())&&!assignments.docs.some(x=>pendingRetry(x.data())),'Faculty has active/upcoming examinations or pending reattempts. Finish those before deleting.','failed-precondition');t.update(ref,{active:false,deletionPending:true,updatedAt:now()});});
    try{try{await auth.deleteUser(uid);}catch(e){if(e.code!=='auth/user-not-found')throw e;}const tokens=c('device_tokens').where('uid','==',uid);for(;;){const snap=await tokens.limit(400).get();if(snap.empty)break;const batch=db.batch();for(const token of snap.docs)batch.delete(token.ref);await batch.commit();}await db.recursiveDelete(c('inboxes').doc(uid));
        const challenges=await c('learning_challenges').where('ownerUid','==',uid).get();for(const item of challenges.docs){if(item.data().published===true)await item.ref.update({published:false,updatedAt:now()});}
        await db.runTransaction(async t=>{const s=await t.get(ref);if(!s.exists)return;need(s.data().role==='faculty'&&s.data().deletionPending,'Deletion state changed.');t.delete(ref);t.delete(c('personal_profiles').doc(uid));t.create(c('activity_logs').doc(),{actorUid:u.uid,actorName:u.name,action:'deleteFaculty',target:uid,createdAt:now()});});
    }catch(e){fail('Faculty deletion incomplete. Account is inactive; retry deletion.','failed-precondition');}return {ok:true};
}

// Personal profiles are separate from institutional account records. Only the
// authenticated owner can read or replace this document through the callable.
const profileFields={bio:1500,phone:30,qualifications:1000,skills:700,interests:700,achievements:1000,certifications:1000,location:120};
const facultyProfileFields={designation:120,specialization:300,experience:500,researchInterests:700};
const studentProfileFields={careerGoal:500,projects:1000,training:700};
const profileLinks=['website','linkedin','github'];
function personalFields(roleName){return {...profileFields,...(roleName==='faculty'?facultyProfileFields:roleName==='student'?studentProfileFields:{})};}
function profilePhoto(value){
    if(value==='')return '';
    const prefix='data:image/jpeg;base64,';
    need(typeof value==='string'&&value.startsWith(prefix)&&value.length<=123000,'Profile photo must be a compressed JPEG (maximum 90 KB).');
    const encoded=value.slice(prefix.length);
    need(/^[A-Za-z0-9+/]+={0,2}$/.test(encoded),'Invalid profile photo.');
    const bytes=Buffer.from(encoded,'base64');
    need(bytes.toString('base64')===encoded&&bytes.length<=90*1024&&bytes.length>10&&bytes[0]===255&&bytes[1]===216&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217,'Invalid JPEG photo.');
    // Validate JPEG segment bounds and dimensions before the first scan.
    let pos=2,width=0,height=0,scan=false;
    while(pos<bytes.length-2){
        need(bytes[pos++]===255,'Invalid JPEG photo.');
        while(bytes[pos]===255)pos++;
        const marker=bytes[pos++];
        need(pos+2<=bytes.length,'Invalid JPEG photo.');
        const length=bytes.readUInt16BE(pos);
        need(length>=2&&pos+length<=bytes.length-2,'Invalid JPEG photo.');
        if([0xc0,0xc1,0xc2].includes(marker)){
            need(length>=8,'Invalid JPEG photo.');height=bytes.readUInt16BE(pos+3);width=bytes.readUInt16BE(pos+5);
        }
        if(marker===0xda){scan=true;break;}
        pos+=length;
    }
    need(scan&&width>0&&height>0&&width<=512&&height<=512,'Photo must be at most 512 × 512 pixels.');
    return value;
}
function normalizePersonalProfile(roleName,d){
    need(d&&typeof d==='object'&&!Array.isArray(d),'Invalid profile.');
    const fields=personalFields(roleName),allowed=new Set([...Object.keys(fields),...profileLinks,'photo','expectedUpdatedAt']);
    need(Object.keys(d).every(key=>allowed.has(key)),'Only personal profile fields may be edited.');
    const result={};
    for(const [key,max] of Object.entries(fields)){
        const value=d[key]??'';need(typeof value==='string'&&value.trim().length<=max,'Invalid '+key+' (maximum '+max+' characters).');result[key]=value.trim();
    }
    need(!result.phone||/^[+0-9() .-]{5,30}$/.test(result.phone),'Enter a valid contact number.');
    for(const key of profileLinks){const value=d[key]??'';need(typeof value==='string','Invalid profile link.');result[key]=extensionLink(value.trim());}
    result.photo=profilePhoto(d.photo??'');
    return result;
}
async function myProfile(u){
    role(u,'student','faculty','superadmin');need(!u.deletionPending,'Account is inactive.','permission-denied');
    const snap=await c('personal_profiles').doc(u.uid).get();
    const stored=snap.data()||{},data={};
    for(const key of [...Object.keys(personalFields(u.role)),...profileLinks,'photo'])data[key]=typeof stored[key]==='string'?stored[key]:'';
    return {...data,updatedAt:stored.updatedAt||0};
}
async function saveMyProfile(u,d){
    role(u,'student','faculty','superadmin');
    const value=normalizePersonalProfile(u.role,d);
    const expected=d.expectedUpdatedAt;
    need(Number.isSafeInteger(expected)&&expected>=0,'Refresh your profile before saving.');
    const account=c('users').doc(u.uid),ref=c('personal_profiles').doc(u.uid);
    return db.runTransaction(async t=>{
        const [a,p]=await Promise.all([t.get(account),t.get(ref)]),fresh=a.data();
        need(a.exists&&fresh.active===true&&!fresh.deletionPending&&!fresh.mustChangePassword&&fresh.role===u.role,'Account is not eligible to edit its profile.','permission-denied');
        const last=p.data()?.updatedAt||0;
        need(last===expected,'Profile changed elsewhere. Refresh before saving.','failed-precondition');
        const updatedAt=Math.max(now(),last+1);
        t.set(ref,{...value,updatedAt});
        return {ok:true,updatedAt,profile:value};
    });
}

// TTEP 3.0: independent practice content, never sourced from examination papers.
// Coding exercises are either output quizzes or faculty-reviewed source text.
// No student code is executed on the client or server.
const learningBuiltins = [
 ['p-algo-1','practice','Algorithms','Linear search','What is the worst-case time complexity of linear search?',['O(1)','O(log n)','O(n)','O(n²)'],2,'In the worst case every item is inspected.'],
 ['p-db-1','practice','Databases','Primary keys','Which property must a primary key have?',['Duplicate values','Unique, non-null values','Only text values','Only negative values'],1,'A primary key uniquely identifies a row and cannot be null.'],
 ['p-os-1','practice','Operating systems','Processes','Which scheduling algorithm uses a fixed time quantum?',['FCFS','SJF','Round Robin','Priority without preemption'],2,'Round Robin rotates runnable processes after a time quantum.'],
 ['p-net-1','practice','Networking','Network protocols','Which protocol provides reliable ordered byte delivery?',['UDP','TCP','ARP','ICMP'],1,'TCP provides a reliable ordered byte stream.'],
 ['p-web-1','practice','Web technology','HTML forms','Which HTTP method is typically used to submit a new resource?',['GET','POST','HEAD','TRACE'],1,'POST submits data for processing or resource creation.'],
 ['p-ds-1','practice','Data structures','Stack','A stack follows which ordering?',['FIFO','LIFO','Random','Sorted'],1,'Last in, first out.'],
 ['p-ml-1','practice','Machine learning','Evaluation','What does a confusion matrix summarize?',['Training time only','Class prediction counts','Disk usage','Learning rate only'],1,'It counts predictions against actual classes.'],
 ['p-oop-1','practice','OOP','Encapsulation','What is encapsulation?',['Combining data and behavior with controlled access','Sorting arrays','Deleting classes','Running only one thread'],0,'Encapsulation controls access to an object’s internal state.'],
 ['p-math-1','practice','Mathematics','Percentages','A student scores 36 out of 45. What is the percentage?',['70%','75%','80%','85%'],2,'36 divided by 45 times 100 equals 80.'],
 ['p-sec-1','practice','Security','Passwords','Which is a safer password storage approach?',['Plain text','Reversible encoding only','Salted adaptive password hashing','A shared password for all users'],2,'Adaptive password hashing with a unique salt makes guessing more expensive.'],
 ['c-c-1','coding','C','Integer division','Predict the output:\n#include <stdio.h>\nint main(void) { printf("%d", 7 / 2); return 0; }',['3','3.5','4','7'],0,'Both operands are integers, so the fractional part is discarded.'],
 ['c-c-2','coding','C','Loops','Predict the output:\n#include <stdio.h>\nint main(void) { int s=0; for(int i=1;i<=4;i++) s+=i; printf("%d",s); return 0; }',['4','6','10','16'],2,'1 + 2 + 3 + 4 = 10.'],
 ['c-java-1','coding','Java','String length','Predict the output inside main:\nString s = "TTEP";\nSystem.out.println(s.length());',['3','4','5','Error'],1,'The string contains four characters.'],
 ['c-java-2','coding','Java','Arrays','Predict the output inside main:\nint[] a = {3, 6, 9};\nSystem.out.println(a[1]);',['3','6','9','Error'],1,'Java arrays are zero-indexed.'],
 ['c-py-1','coding','Python','Range','Predict the output:\nprint(sum(range(1, 5)))',['6','10','15','5'],1,'range(1,5) produces 1,2,3,4.'],
 ['c-py-2','coding','Python','Lists','Predict the output:\na = [2, 4, 6]\na.append(8)\nprint(len(a))',['3','4','8','Error'],1,'append adds one element to the list.'],
 ['c-js-1','coding','JavaScript','Strict equality','Predict the output:\nconsole.log(2 === "2");',['true','false','2','undefined'],1,'Strict equality does not coerce operand types.'],
 ['c-js-2','coding','JavaScript','Array mapping','Predict the output:\nconsole.log([1,2,3].map(x => x*2).join(","));',['1,2,3','2,4,6','6','undefined'],1,'map produces a new array with each value doubled.']
,
 // Expanded built-in library. Stable IDs preserve previous learning receipts.
 ["lib-practice-001", "practice", "C", "Which header declares printf and scanf?", "Which header declares printf and scanf?", ["string.h", "math.h", "stdlib.h", "stdio.h"], 3, "Correct answer: stdio.h."],
 ["lib-practice-002", "practice", "C", "What is the usual return type of a standard hosted main function?", "What is the usual return type of a standard hosted main function?", ["char", "int", "void", "double"], 1, "Correct answer: int."],
 ["lib-practice-003", "practice", "C", "Which operator obtains the address of a variable?", "Which operator obtains the address of a variable?", ["*", "!", "&", "%"], 2, "Correct answer: &."],
 ["lib-practice-004", "practice", "C", "What terminates a C string?", "What terminates a C string?", ["Null character '\\0'", "Space", "Newline", "EOF"], 0, "Correct answer: Null character '\\0'."],
 ["lib-practice-005", "practice", "C", "Which function allocates uninitialized dynamic memory?", "Which function allocates uninitialized dynamic memory?", ["malloc", "calloc", "free", "strlen"], 0, "Correct answer: malloc."],
 ["lib-practice-006", "practice", "C", "Which function releases dynamically allocated memory?", "Which function releases dynamically allocated memory?", ["close", "delete", "remove", "free"], 3, "Correct answer: free."],
 ["lib-practice-007", "practice", "C", "What does sizeof(char) equal in C?", "What does sizeof(char) equal in C?", ["4", "2", "1", "8"], 2, "Correct answer: 1."],
 ["lib-practice-008", "practice", "C", "Which statement skips the rest of a loop iteration?", "Which statement skips the rest of a loop iteration?", ["return", "goto end", "continue", "break"], 2, "Correct answer: continue."],
 ["lib-practice-009", "practice", "C", "Which declaration creates an array of five integers?", "Which declaration creates an array of five integers?", ["array int a[5];", "int a(5);", "int a[5];", "int[5] a;"], 2, "Correct answer: int a[5];."],
 ["lib-practice-010", "practice", "C", "Which operator accesses a structure member through a pointer?", "Which operator accesses a structure member through a pointer?", [".", "::", "=>", "->"], 3, "Correct answer: ->."],
 ["lib-practice-011", "practice", "C", "What does static on a block-scope variable change?", "What does static on a block-scope variable change?", ["Its data type", "Its arithmetic precision", "Its storage duration", "Its scope to every file"], 2, "Correct answer: Its storage duration."],
 ["lib-practice-012", "practice", "C", "Which function reads a line with a specified buffer size?", "Which function reads a line with a specified buffer size?", ["puts", "gets", "fgets", "atoi"], 2, "Correct answer: fgets."],
 ["lib-practice-013", "practice", "C", "What does the preprocessor directive #include do?", "What does the preprocessor directive #include do?", ["Runs a function", "Allocates memory", "Creates a thread", "Includes header contents"], 3, "Correct answer: Includes header contents."],
 ["lib-practice-014", "practice", "C", "Which format specifier prints an int with printf?", "Which format specifier prints an int with printf?", ["%f", "%d", "%s", "%p"], 1, "Correct answer: %d."],
 ["lib-practice-015", "practice", "C", "What does a union share among its members?", "What does a union share among its members?", ["Storage", "Names", "Array indices", "Return types"], 0, "Correct answer: Storage."],
 ["lib-practice-016", "practice", "C++", "Which standard container grows dynamically like an array?", "Which standard container grows dynamically like an array?", ["std::pair", "std::tuple", "std::vector", "std::array"], 2, "Correct answer: std::vector."],
 ["lib-practice-017", "practice", "C++", "What keyword permits runtime polymorphic dispatch?", "What keyword permits runtime polymorphic dispatch?", ["const", "inline", "virtual", "static"], 2, "Correct answer: virtual."],
 ["lib-practice-018", "practice", "C++", "Which feature automatically releases resources when an object dies?", "Which feature automatically releases resources when an object dies?", ["Type erasure only", "Macro expansion", "RAII", "Pointer arithmetic"], 2, "Correct answer: RAII."],
 ["lib-practice-019", "practice", "C++", "Which smart pointer represents exclusive ownership?", "Which smart pointer represents exclusive ownership?", ["std::unique_ptr", "std::weak_ptr", "std::shared_ptr", "Raw reference"], 0, "Correct answer: std::unique_ptr."],
 ["lib-practice-020", "practice", "C++", "Which operator qualifies a namespace name?", "Which operator qualifies a namespace name?", ["&&", "::", ".", "->"], 1, "Correct answer: ::."],
 ["lib-practice-021", "practice", "C++", "Which access specifier allows derived classes but not arbitrary callers?", "Which access specifier allows derived classes but not arbitrary callers?", ["private only", "friend only", "public", "protected"], 3, "Correct answer: protected."],
 ["lib-practice-022", "practice", "C++", "Which function is called when an object is destroyed?", "Which function is called when an object is destroyed?", ["main", "Destructor", "Copy assignment", "Constructor"], 1, "Correct answer: Destructor."],
 ["lib-practice-023", "practice", "C++", "Which container stores unique keys in sorted order?", "Which container stores unique keys in sorted order?", ["std::stack", "std::set", "std::vector", "std::queue"], 1, "Correct answer: std::set."],
 ["lib-practice-024", "practice", "C++", "What does a reference generally require when declared?", "What does a reference generally require when declared?", ["A namespace", "A malloc call", "An initializer", "A virtual function"], 2, "Correct answer: An initializer."],
 ["lib-practice-025", "practice", "C++", "What does const on a member function restrict?", "What does const on a member function restrict?", ["All function calls", "Construction of objects", "Modification of non-mutable members through this", "Return values to integers"], 2, "Correct answer: Modification of non-mutable members through this."],
 ["lib-practice-026", "practice", "C++", "Which facility enables generic types and functions?", "Which facility enables generic types and functions?", ["Comments", "Templates", "Namespaces only", "Labels"], 1, "Correct answer: Templates."],
 ["lib-practice-027", "practice", "C++", "Which header provides std::cout?", "Which header provides std::cout?", ["vector", "string_view", "cstdio only", "iostream"], 3, "Correct answer: iostream."],
 ["lib-practice-028", "practice", "C++", "Which cast is used for checked polymorphic downcasts?", "Which cast is used for checked polymorphic downcasts?", ["const_cast", "dynamic_cast", "reinterpret_cast", "static_cast always"], 1, "Correct answer: dynamic_cast."],
 ["lib-practice-029", "practice", "C++", "What is function overloading?", "What is function overloading?", ["Changing a return type only", "Calling through a pointer", "Same name with distinct parameter signatures", "Deleting a function"], 2, "Correct answer: Same name with distinct parameter signatures."],
 ["lib-practice-030", "practice", "C++", "Which standard algorithm sorts a random-access range?", "Which standard algorithm sorts a random-access range?", ["std::sort", "std::find", "std::count", "std::reverse"], 0, "Correct answer: std::sort."],
 ["lib-practice-031", "practice", "Java", "Which component executes Java bytecode?", "Which component executes Java bytecode?", ["javac", "Javadoc", "JVM", "JAR manifest"], 2, "Correct answer: JVM."],
 ["lib-practice-032", "practice", "Java", "Which keyword declares inheritance from a class?", "Which keyword declares inheritance from a class?", ["superclass", "extends", "inherits", "implements"], 1, "Correct answer: extends."],
 ["lib-practice-033", "practice", "Java", "Which keyword prevents subclassing a class?", "Which keyword prevents subclassing a class?", ["static", "private", "abstract", "final"], 3, "Correct answer: final."],
 ["lib-practice-034", "practice", "Java", "Which collection stores key-value associations?", "Which collection stores key-value associations?", ["List", "Map", "Queue", "Set"], 1, "Correct answer: Map."],
 ["lib-practice-035", "practice", "Java", "Which method compares String contents?", "Which method compares String contents?", ["compareIdentity", "equals", "== only", "hashCode only"], 1, "Correct answer: equals."],
 ["lib-practice-036", "practice", "Java", "Which keyword starts an exception handler?", "Which keyword starts an exception handler?", ["throws", "finally only", "throw", "catch"], 3, "Correct answer: catch."],
 ["lib-practice-037", "practice", "Java", "Which interface defines a single abstract method for a lambda?", "Which interface defines a single abstract method for a lambda?", ["Functional interface", "Package", "Abstract class", "Marker interface only"], 0, "Correct answer: Functional interface."],
 ["lib-practice-038", "practice", "Java", "Which access modifier limits a member to its declaring class?", "Which access modifier limits a member to its declaring class?", ["protected", "default package", "private", "public"], 2, "Correct answer: private."],
 ["lib-practice-039", "practice", "Java", "Which method is the conventional Java application entry point?", "Which method is the conventional Java application entry point?", ["public static void main(String[] args)", "public run()", "int main()", "void start()"], 0, "Correct answer: public static void main(String[] args)."],
 ["lib-practice-040", "practice", "Java", "Which collection preserves insertion order and permits duplicates?", "Which collection preserves insertion order and permits duplicates?", ["TreeSet", "HashMap", "ArrayList", "HashSet"], 2, "Correct answer: ArrayList."],
 ["lib-practice-041", "practice", "Java", "What does autoboxing do?", "What does autoboxing do?", ["Compiles bytecode to source", "Converts primitive values to wrapper objects", "Creates packages", "Locks threads"], 1, "Correct answer: Converts primitive values to wrapper objects."],
 ["lib-practice-042", "practice", "Java", "Which block normally runs whether a try block succeeds or throws?", "Which block normally runs whether a try block succeeds or throws?", ["finally", "for", "switch", "catch only"], 0, "Correct answer: finally."],
 ["lib-practice-043", "practice", "Java", "Which keyword refers to the current object?", "Which keyword refers to the current object?", ["self", "current", "this", "super"], 2, "Correct answer: this."],
 ["lib-practice-044", "practice", "Java", "Which class is immutable?", "Which class is immutable?", ["String", "StringBuilder", "ArrayList", "HashMap"], 0, "Correct answer: String."],
 ["lib-practice-045", "practice", "Java", "Which construct manages resources that implement AutoCloseable?", "Which construct manages resources that implement AutoCloseable?", ["enhanced for", "static initializer", "switch expression", "try-with-resources"], 3, "Correct answer: try-with-resources."],
 ["lib-practice-046", "practice", "Python", "Which built-in collection is immutable?", "Which built-in collection is immutable?", ["set", "list", "tuple", "dict"], 2, "Correct answer: tuple."],
 ["lib-practice-047", "practice", "Python", "Which keyword defines a function?", "Which keyword defines a function?", ["lambda only", "def", "function", "func"], 1, "Correct answer: def."],
 ["lib-practice-048", "practice", "Python", "Which operator tests identity rather than value equality?", "Which operator tests identity rather than value equality?", ["==", "is", "in", "!="], 1, "Correct answer: is."],
 ["lib-practice-049", "practice", "Python", "Which function returns the length of a collection?", "Which function returns the length of a collection?", ["size", "length", "len", "count only"], 2, "Correct answer: len."],
 ["lib-practice-050", "practice", "Python", "Which data type maps keys to values?", "Which data type maps keys to values?", ["dict", "tuple", "float", "bool"], 0, "Correct answer: dict."],
 ["lib-practice-051", "practice", "Python", "What does indentation define in Python?", "What does indentation define in Python?", ["Code blocks", "File encoding only", "Variable types", "Comment syntax"], 0, "Correct answer: Code blocks."],
 ["lib-practice-052", "practice", "Python", "Which keyword creates an anonymous expression function?", "Which keyword creates an anonymous expression function?", ["lambda", "yield", "defclass", "pass"], 0, "Correct answer: lambda."],
 ["lib-practice-053", "practice", "Python", "Which method adds one item at the end of a list?", "Which method adds one item at the end of a list?", ["append", "extend only", "push", "insertEnd"], 0, "Correct answer: append."],
 ["lib-practice-054", "practice", "Python", "Which exception is raised for division by zero?", "Which exception is raised for division by zero?", ["IndexError", "KeyError", "ZeroDivisionError", "ValueError always"], 2, "Correct answer: ZeroDivisionError."],
 ["lib-practice-055", "practice", "Python", "Which statement imports a module?", "Which statement imports a module?", ["include", "require", "import", "using"], 2, "Correct answer: import."],
 ["lib-practice-056", "practice", "Python", "What does a generator yield?", "What does a generator yield?", ["All values necessarily at once", "Class definitions", "Values lazily", "Only strings"], 2, "Correct answer: Values lazily."],
 ["lib-practice-057", "practice", "Python", "Which context manager syntax handles file cleanup?", "Which context manager syntax handles file cleanup?", ["import open", "using file", "try open(...) only", "with open(...) as f:"], 3, "Correct answer: with open(...) as f:."],
 ["lib-practice-058", "practice", "Python", "Which operator computes floor division?", "Which operator computes floor division?", ["//", "%", "**", "/"], 0, "Correct answer: //."],
 ["lib-practice-059", "practice", "Python", "Which built-in removes duplicate hashable items by constructing a collection?", "Which built-in removes duplicate hashable items by constructing a collection?", ["set", "list", "str", "tuple"], 0, "Correct answer: set."],
 ["lib-practice-060", "practice", "Python", "Which method returns dictionary key-value pairs as a view?", "Which method returns dictionary key-value pairs as a view?", ["values", "keys", "items", "entries"], 2, "Correct answer: items."],
 ["lib-practice-061", "practice", "JavaScript", "Which declaration has block scope and allows reassignment?", "Which declaration has block scope and allows reassignment?", ["function only", "let", "const", "var only"], 1, "Correct answer: let."],
 ["lib-practice-062", "practice", "JavaScript", "Which equality operator does not coerce operand types?", "Which equality operator does not coerce operand types?", ["=", "===", "==", "!="], 1, "Correct answer: ===."],
 ["lib-practice-063", "practice", "JavaScript", "Which method returns a new array of transformed elements?", "Which method returns a new array of transformed elements?", ["forEach", "pop", "map", "push"], 2, "Correct answer: map."],
 ["lib-practice-064", "practice", "JavaScript", "Which method selects elements satisfying a predicate?", "Which method selects elements satisfying a predicate?", ["join", "reduce", "filter", "shift"], 2, "Correct answer: filter."],
 ["lib-practice-065", "practice", "JavaScript", "Which object represents eventual asynchronous completion?", "Which object represents eventual asynchronous completion?", ["Map only", "Date", "Promise", "Array"], 2, "Correct answer: Promise."],
 ["lib-practice-066", "practice", "JavaScript", "Which syntax expands iterable elements into an array?", "Which syntax expands iterable elements into an array?", ["??", "=>", "::", "..."], 3, "Correct answer: ...."],
 ["lib-practice-067", "practice", "JavaScript", "What does JSON.parse do?", "What does JSON.parse do?", ["Serializes an object", "Parses JSON text into a value", "Encrypts text", "Fetches a URL"], 1, "Correct answer: Parses JSON text into a value."],
 ["lib-practice-068", "practice", "JavaScript", "Which operator provides a fallback only for null or undefined?", "Which operator provides a fallback only for null or undefined?", ["??", "&&", "||", "!"], 0, "Correct answer: ??."],
 ["lib-practice-069", "practice", "JavaScript", "Which event method prevents a default browser action?", "Which event method prevents a default browser action?", ["preventDefault", "stopPropagation only", "cancelEvent", "removeListener"], 0, "Correct answer: preventDefault."],
 ["lib-practice-070", "practice", "JavaScript", "Which array method combines elements using an accumulator?", "Which array method combines elements using an accumulator?", ["includes", "sort", "slice", "reduce"], 3, "Correct answer: reduce."],
 ["lib-practice-071", "practice", "JavaScript", "Which keyword pauses an async function until a promise settles?", "Which keyword pauses an async function until a promise settles?", ["wait", "yield only", "pause", "await"], 3, "Correct answer: await."],
 ["lib-practice-072", "practice", "JavaScript", "Which object stores unique values?", "Which object stores unique values?", ["Array", "Object only", "String", "Set"], 3, "Correct answer: Set."],
 ["lib-practice-073", "practice", "JavaScript", "What does Object.keys return?", "What does Object.keys return?", ["All inherited properties", "A JSON string", "Own enumerable string-keyed property names", "All values"], 2, "Correct answer: Own enumerable string-keyed property names."],
 ["lib-practice-074", "practice", "JavaScript", "Which built-in function parses an integer from a string?", "Which built-in function parses an integer from a string?", ["parseInt", "Number.isInteger", "String", "parseFloat only"], 0, "Correct answer: parseInt."],
 ["lib-practice-075", "practice", "JavaScript", "What is a closure?", "What is a closure?", ["A closed browser window", "An array copy", "A function with access to its lexical environment", "A JSON object"], 2, "Correct answer: A function with access to its lexical environment."],
 ["lib-practice-076", "practice", "TypeScript", "What is TypeScript primarily?", "What is TypeScript primarily?", ["A database", "A CSS preprocessor", "JavaScript with static type checking", "A browser engine"], 2, "Correct answer: JavaScript with static type checking."],
 ["lib-practice-077", "practice", "TypeScript", "Which type means a value could be anything but needs narrowing before use?", "Which type means a value could be anything but needs narrowing before use?", ["never", "any", "void", "unknown"], 3, "Correct answer: unknown."],
 ["lib-practice-078", "practice", "TypeScript", "Which operator forms a union type?", "Which operator forms a union type?", ["+", "=>", "&", "|"], 3, "Correct answer: |."],
 ["lib-practice-079", "practice", "TypeScript", "Which keyword defines a reusable type alias?", "Which keyword defines a reusable type alias?", ["type", "var", "typedef", "alias"], 0, "Correct answer: type."],
 ["lib-practice-080", "practice", "TypeScript", "Which syntax marks an optional property?", "Which syntax marks an optional property?", ["optional name string", "name: string?", "name!: string", "name?: string"], 3, "Correct answer: name?: string."],
 ["lib-practice-081", "practice", "TypeScript", "Which type represents a function that never returns normally?", "Which type represents a function that never returns normally?", ["unknown", "any", "never", "void"], 2, "Correct answer: never."],
 ["lib-practice-082", "practice", "TypeScript", "What does a generic type parameter enable?", "What does a generic type parameter enable?", ["Runtime encryption", "SQL queries", "DOM rendering only", "Reusable typed code"], 3, "Correct answer: Reusable typed code."],
 ["lib-practice-083", "practice", "TypeScript", "Which modifier prevents assignment to a property through that type?", "Which modifier prevents assignment to a property through that type?", ["export", "readonly", "mutable", "static"], 1, "Correct answer: readonly."],
 ["lib-practice-084", "practice", "TypeScript", "Which operator produces a union of an object's property keys?", "Which operator produces a union of an object's property keys?", ["delete", "typeof only", "keyof", "instanceof"], 2, "Correct answer: keyof."],
 ["lib-practice-085", "practice", "TypeScript", "Which utility makes all properties optional?", "Which utility makes all properties optional?", ["Readonly", "Pick only", "Partial", "Required"], 2, "Correct answer: Partial."],
 ["lib-practice-086", "practice", "TypeScript", "Which utility selects specified properties?", "Which utility selects specified properties?", ["Omit always", "Record only", "Pick", "Exclude only"], 2, "Correct answer: Pick."],
 ["lib-practice-087", "practice", "TypeScript", "Which feature refines a type using a condition?", "Which feature refines a type using a condition?", ["Type erasure only", "Bundling", "Minification", "Type narrowing"], 3, "Correct answer: Type narrowing."],
 ["lib-practice-088", "practice", "TypeScript", "What does TypeScript compile to for browser execution?", "What does TypeScript compile to for browser execution?", ["Java bytecode", "SQL", "JavaScript", "Python"], 2, "Correct answer: JavaScript."],
 ["lib-practice-089", "practice", "TypeScript", "Which configuration file commonly controls the compiler?", "Which configuration file commonly controls the compiler?", ["firebase.json", "index.html", "tsconfig.json", "package-lock.json only"], 2, "Correct answer: tsconfig.json."],
 ["lib-practice-090", "practice", "TypeScript", "What is an interface typically used to describe?", "What is an interface typically used to describe?", ["A running process", "A database index", "An object shape", "A CSS selector"], 2, "Correct answer: An object shape."],
 ["lib-practice-091", "practice", "React", "What is a React component?", "What is a React component?", ["A CSS file only", "A reusable UI unit", "A database row", "A TCP socket"], 1, "Correct answer: A reusable UI unit."],
 ["lib-practice-092", "practice", "React", "Which hook holds local component state?", "Which hook holds local component state?", ["useEffect only", "useState", "useContext only", "useRef only"], 1, "Correct answer: useState."],
 ["lib-practice-093", "practice", "React", "Which hook runs effects after rendering commits?", "Which hook runs effects after rendering commits?", ["useState", "useEffect", "useReducer only", "useId only"], 1, "Correct answer: useEffect."],
 ["lib-practice-094", "practice", "React", "What should a list key ideally be?", "What should a list key ideally be?", ["Always zero", "Stable unique identity among siblings", "A CSS class", "A random value each render"], 1, "Correct answer: Stable unique identity among siblings."],
 ["lib-practice-095", "practice", "React", "How should React state objects generally be updated?", "How should React state objects generally be updated?", ["By creating a new object", "By modifying props", "By direct mutation only", "By changing the DOM manually"], 0, "Correct answer: By creating a new object."],
 ["lib-practice-096", "practice", "React", "What are props?", "What are props?", ["Browser cookies", "Global CSS only", "Database credentials", "Inputs supplied to a component"], 3, "Correct answer: Inputs supplied to a component."],
 ["lib-practice-097", "practice", "React", "Which hook accesses a context value?", "Which hook accesses a context value?", ["useMemo only", "useId", "useContext", "useState only"], 2, "Correct answer: useContext."],
 ["lib-practice-098", "practice", "React", "What is a controlled input?", "What is a controlled input?", ["A server database", "An input whose value is managed by React state", "A disabled input only", "An input without a value"], 1, "Correct answer: An input whose value is managed by React state."],
 ["lib-practice-099", "practice", "React", "Which JSX attribute corresponds to HTML class?", "Which JSX attribute corresponds to HTML class?", ["classList", "styleName", "cssClass", "className"], 3, "Correct answer: className."],
 ["lib-practice-100", "practice", "React", "Which hook can retain a mutable value without triggering rerender?", "Which hook can retain a mutable value without triggering rerender?", ["useState", "useRef", "useTransition only", "useEffect"], 1, "Correct answer: useRef."],
 ["lib-practice-101", "practice", "React", "Which pattern shares state between sibling components?", "Which pattern shares state between sibling components?", ["Mutate sibling props", "Use random keys", "Lift state to their common parent", "Create a new root per click"], 2, "Correct answer: Lift state to their common parent."],
 ["lib-practice-102", "practice", "React", "What does a Fragment group?", "What does a Fragment group?", ["Network requests", "Database transactions", "CSS variables", "Children without an extra DOM wrapper"], 3, "Correct answer: Children without an extra DOM wrapper."],
 ["lib-practice-103", "practice", "React", "What should an effect cleanup do for a subscription?", "What should an effect cleanup do for a subscription?", ["Unsubscribe", "Add a second subscription", "Reset all props", "Delete the component file"], 0, "Correct answer: Unsubscribe."],
 ["lib-practice-104", "practice", "React", "What is conditional rendering?", "What is conditional rendering?", ["Installing React", "Changing database schemas", "Choosing UI based on a condition", "Executing SQL"], 2, "Correct answer: Choosing UI based on a condition."],
 ["lib-practice-105", "practice", "React", "Which event prop handles a button click?", "Which event prop handles a button click?", ["onClick", "clickHandler only", "onSubmit always", "onclicked"], 0, "Correct answer: onClick."],
 ["lib-practice-106", "practice", "Node.js", "What is Node.js?", "What is Node.js?", ["A JavaScript runtime outside the browser", "A Java compiler", "A CSS framework", "A relational database"], 0, "Correct answer: A JavaScript runtime outside the browser."],
 ["lib-practice-107", "practice", "Node.js", "Which built-in module handles file paths?", "Which built-in module handles file paths?", ["node:sql", "node:path", "node:react", "node:html"], 1, "Correct answer: node:path."],
 ["lib-practice-108", "practice", "Node.js", "Which built-in module provides file operations?", "Which built-in module provides file operations?", ["node:fs", "node:jsx", "node:dom", "node:css"], 0, "Correct answer: node:fs."],
 ["lib-practice-109", "practice", "Node.js", "What does npm commonly manage?", "What does npm commonly manage?", ["JavaScript packages and scripts", "SQL tables", "IP addresses", "Java classes"], 0, "Correct answer: JavaScript packages and scripts."],
 ["lib-practice-110", "practice", "Node.js", "Which property provides environment variables?", "Which property provides environment variables?", ["global.env always", "document.env", "process.env", "window.env"], 2, "Correct answer: process.env."],
 ["lib-practice-111", "practice", "Node.js", "Which module system uses require and module.exports?", "Which module system uses require and module.exports?", ["JSX", "ES modules only", "SQL", "CommonJS"], 3, "Correct answer: CommonJS."],
 ["lib-practice-112", "practice", "Node.js", "Which keyword imports ES module exports?", "Which keyword imports ES module exports?", ["include", "using", "require only", "import"], 3, "Correct answer: import."],
 ["lib-practice-113", "practice", "Node.js", "What is the event loop responsible for?", "What is the event loop responsible for?", ["Scheduling asynchronous callbacks and tasks", "Creating database tables", "Compiling CSS only", "Rendering React DOM always"], 0, "Correct answer: Scheduling asynchronous callbacks and tasks."],
 ["lib-practice-114", "practice", "Node.js", "Which method listens for an EventEmitter event?", "Which method listens for an EventEmitter event?", ["append", "on", "select", "push"], 1, "Correct answer: on."],
 ["lib-practice-115", "practice", "Node.js", "Which built-in class handles binary data?", "Which built-in class handles binary data?", ["Map only", "Buffer", "String only", "HTMLElement"], 1, "Correct answer: Buffer."],
 ["lib-practice-116", "practice", "Node.js", "Which command installs locked dependencies from package-lock.json?", "Which command installs locked dependencies from package-lock.json?", ["npm init", "npm start", "npm ci", "npm test"], 2, "Correct answer: npm ci."],
 ["lib-practice-117", "practice", "MERN", "In a typical MERN app, which component handles API route logic?", "In a typical MERN app, which component handles API route logic?", ["React CSS only", "Express running on Node.js", "HTML forms only", "MongoDB indexes"], 1, "Correct answer: Express running on Node.js."],
 ["lib-practice-118", "practice", "Node.js", "Which API schedules a callback after a minimum delay?", "Which API schedules a callback after a minimum delay?", ["clearTimeout", "setTimeout", "JSON.parse", "setImmediate only"], 1, "Correct answer: setTimeout."],
 ["lib-practice-119", "practice", "Node.js", "What is a stream useful for?", "What is a stream useful for?", ["Changing source syntax", "Rendering a CSS grid", "Processing data in chunks", "Always loading entire files"], 2, "Correct answer: Processing data in chunks."],
 ["lib-practice-120", "practice", "Node.js", "Which property gives command-line arguments?", "Which property gives command-line arguments?", ["process.env", "process.argv", "document.args", "global.args always"], 1, "Correct answer: process.argv."],
 ["lib-practice-121", "practice", "Express", "Which method registers a GET route?", "Which method registers a GET route?", ["app.get", "app.select", "app.fetch", "app.read"], 0, "Correct answer: app.get."],
 ["lib-practice-122", "practice", "Express", "Which method sends JSON from a route?", "Which method sends JSON from a route?", ["req.json", "res.parse", "res.json", "app.json only"], 2, "Correct answer: res.json."],
 ["lib-practice-123", "practice", "Express", "What is middleware?", "What is middleware?", ["A SQL table", "A React hook", "A function in the request-response pipeline", "A CSS rule"], 2, "Correct answer: A function in the request-response pipeline."],
 ["lib-practice-124", "practice", "Express", "Which function passes control to the next middleware?", "Which function passes control to the next middleware?", ["return next route", "next", "continue only", "res.end always"], 1, "Correct answer: next."],
 ["lib-practice-125", "practice", "Express", "Which middleware parses JSON request bodies?", "Which middleware parses JSON request bodies?", ["app.get()", "express.json()", "express.static()", "express.Router() only"], 1, "Correct answer: express.json()."],
 ["lib-practice-126", "practice", "Express", "Where are named path parameters found?", "Where are named path parameters found?", ["req.headers only", "req.params", "req.query", "res.params"], 1, "Correct answer: req.params."],
 ["lib-practice-127", "practice", "Express", "Where are URL query parameters found?", "Where are URL query parameters found?", ["res.query", "req.params", "req.query", "app.query"], 2, "Correct answer: req.query."],
 ["lib-practice-128", "practice", "Express", "Which status code indicates resource creation?", "Which status code indicates resource creation?", ["201", "200 only", "500", "404"], 0, "Correct answer: 201."],
 ["lib-practice-129", "practice", "Express", "Which status code indicates missing resource?", "Which status code indicates missing resource?", ["100", "404", "304", "201"], 1, "Correct answer: 404."],
 ["lib-practice-130", "practice", "Express", "Which method sets a response status?", "Which method sets a response status?", ["res.code only", "req.status", "app.status", "res.status"], 3, "Correct answer: res.status."],
 ["lib-practice-131", "practice", "Express", "Which utility groups route handlers?", "Which utility groups route handlers?", ["express.Group()", "express.Model()", "express.Collection()", "express.Router()"], 3, "Correct answer: express.Router()."],
 ["lib-practice-132", "practice", "Express", "What is the usual error middleware signature?", "What is the usual error middleware signature?", ["err, req, res, next", "req, res only", "res, next only", "app, err"], 0, "Correct answer: err, req, res, next."],
 ["lib-practice-133", "practice", "Express", "Which middleware serves static files?", "Which middleware serves static files?", ["app.listen()", "res.send()", "express.json()", "express.static()"], 3, "Correct answer: express.static()."],
 ["lib-practice-134", "practice", "Express", "What should server-side input validation do?", "What should server-side input validation do?", ["Store passwords in plain text", "Disable authentication", "Reject invalid or unauthorized inputs", "Trust all browser fields"], 2, "Correct answer: Reject invalid or unauthorized inputs."],
 ["lib-practice-135", "practice", "MERN", "In MERN, which four technologies form the stack?", "In MERN, which four technologies form the stack?", ["MongoDB, Express, React, Node.js", "MongoDB, Electron, Redis, Next.js", "MariaDB, Express, React, .NET", "MySQL, Ember, Ruby, Nginx"], 0, "Correct answer: MongoDB, Express, React, Node.js."],
 ["lib-practice-136", "practice", "MongoDB", "What is the main unit of data storage in a collection?", "What is the main unit of data storage in a collection?", ["HTML element", "Spreadsheet cell", "Java class", "Document"], 3, "Correct answer: Document."],
 ["lib-practice-137", "practice", "MongoDB", "Which field uniquely identifies a document by default?", "Which field uniquely identifies a document by default?", ["name", "_id", "key always", "index"], 1, "Correct answer: _id."],
 ["lib-practice-138", "practice", "MongoDB", "Which method retrieves matching documents?", "Which method retrieves matching documents?", ["updateOne", "insertOne", "deleteOne", "find"], 3, "Correct answer: find."],
 ["lib-practice-139", "practice", "MongoDB", "Which operator sets a field value in an update?", "Which operator sets a field value in an update?", ["$match", "$sort", "$set", "$limit"], 2, "Correct answer: $set."],
 ["lib-practice-140", "practice", "MongoDB", "Which operator increments a numeric field?", "Which operator increments a numeric field?", ["$unset", "$addFields only", "$rename", "$inc"], 3, "Correct answer: $inc."],
 ["lib-practice-141", "practice", "MongoDB", "Which operator checks membership in a list?", "Which operator checks membership in a list?", ["$in", "$exists only", "$not only", "$gt"], 0, "Correct answer: $in."],
 ["lib-practice-142", "practice", "MongoDB", "Which aggregation stage filters documents?", "Which aggregation stage filters documents?", ["$match", "$group only", "$sort only", "$project only"], 0, "Correct answer: $match."],
 ["lib-practice-143", "practice", "MongoDB", "Which aggregation stage groups documents?", "Which aggregation stage groups documents?", ["$match", "$skip", "$limit", "$group"], 3, "Correct answer: $group."],
 ["lib-practice-144", "practice", "MongoDB", "What does an index primarily improve?", "What does an index primarily improve?", ["HTML layout", "Suitable query performance", "Document size limits", "Password security automatically"], 1, "Correct answer: Suitable query performance."],
 ["lib-practice-145", "practice", "MongoDB", "Which method inserts one document?", "Which method inserts one document?", ["countDocuments", "findOne", "replaceOne", "insertOne"], 3, "Correct answer: insertOne."],
 ["lib-practice-146", "practice", "MongoDB", "Which method counts matching documents?", "Which method counts matching documents?", ["countDocuments", "insertMany", "findOne", "distinct only"], 0, "Correct answer: countDocuments."],
 ["lib-practice-147", "practice", "MongoDB", "Which stage chooses or computes output fields?", "Which stage chooses or computes output fields?", ["$project", "$skip", "$limit", "$match only"], 0, "Correct answer: $project."],
 ["lib-practice-148", "practice", "MongoDB", "Which operator appends an array element?", "Which operator appends an array element?", ["$unset", "$pull", "$rename", "$push"], 3, "Correct answer: $push."],
 ["lib-practice-149", "practice", "MongoDB", "Which operation removes one matching document?", "Which operation removes one matching document?", ["updateOne", "findOne", "deleteOne", "insertOne"], 2, "Correct answer: deleteOne."],
 ["lib-practice-150", "practice", "MERN", "In a typical MERN application, where should database credentials be stored?", "In a typical MERN application, where should database credentials be stored?", ["React client bundle", "URL query strings", "Public HTML", "Server-side environment or secret configuration"], 3, "Correct answer: Server-side environment or secret configuration."],
 ["lib-practice-151", "practice", "SQL", "Which clause filters rows before grouping?", "Which clause filters rows before grouping?", ["SELECT DISTINCT", "HAVING", "ORDER BY", "WHERE"], 3, "Correct answer: WHERE."],
 ["lib-practice-152", "practice", "SQL", "Which clause filters grouped results?", "Which clause filters grouped results?", ["LIMIT", "WHERE only", "FROM", "HAVING"], 3, "Correct answer: HAVING."],
 ["lib-practice-153", "practice", "SQL", "Which function counts rows?", "Which function counts rows?", ["AVG(*)", "COUNT(*)", "TOTALROWS()", "SUM(*)"], 1, "Correct answer: COUNT(*)."],
 ["lib-practice-154", "practice", "SQL", "Which join returns only matched rows?", "Which join returns only matched rows?", ["CROSS JOIN", "LEFT JOIN", "FULL OUTER JOIN", "INNER JOIN"], 3, "Correct answer: INNER JOIN."],
 ["lib-practice-155", "practice", "SQL", "Which clause sorts result rows?", "Which clause sorts result rows?", ["ORDER BY", "WHERE", "GROUP BY", "HAVING"], 0, "Correct answer: ORDER BY."],
 ["lib-practice-156", "practice", "SQL", "Which statement adds new rows?", "Which statement adds new rows?", ["UPDATE", "DROP", "DELETE", "INSERT"], 3, "Correct answer: INSERT."],
 ["lib-practice-157", "practice", "SQL", "Which statement changes existing row values?", "Which statement changes existing row values?", ["SELECT", "INSERT", "CREATE", "UPDATE"], 3, "Correct answer: UPDATE."],
 ["lib-practice-158", "practice", "SQL", "Which statement removes selected rows?", "Which statement removes selected rows?", ["CREATE INDEX", "DROP TABLE", "ALTER TABLE", "DELETE"], 3, "Correct answer: DELETE."],
 ["lib-practice-159", "practice", "SQL", "Which predicate tests a null value?", "Which predicate tests a null value?", ["IS NULL", "LIKE NULL always", "== NULL", "= NULL"], 0, "Correct answer: IS NULL."],
 ["lib-practice-160", "practice", "SQL", "Which function computes an arithmetic mean?", "Which function computes an arithmetic mean?", ["MIN", "AVG", "MAX", "COUNT"], 1, "Correct answer: AVG."],
 ["lib-practice-161", "practice", "SQL", "Which keyword removes duplicate result rows?", "Which keyword removes duplicate result rows?", ["FILTER", "GROUP only", "DISTINCT", "UNIQUE ROWS only"], 2, "Correct answer: DISTINCT."],
 ["lib-practice-162", "practice", "SQL", "Which operator combines compatible queries and removes duplicate rows?", "Which operator combines compatible queries and removes duplicate rows?", ["UNION", "JOIN", "INTERSECT ALL always", "UNION ALL"], 0, "Correct answer: UNION."],
 ["lib-practice-163", "practice", "SQL", "Which constraint prevents null values?", "Which constraint prevents null values?", ["DEFAULT", "CHECK only", "INDEX", "NOT NULL"], 3, "Correct answer: NOT NULL."],
 ["lib-practice-164", "practice", "SQL", "Which clause groups rows by shared values?", "Which clause groups rows by shared values?", ["WHERE", "GROUP BY", "ORDER BY", "LIMIT"], 1, "Correct answer: GROUP BY."],
 ["lib-practice-165", "practice", "SQL", "Which SQL command ends a transaction and saves its changes?", "Which SQL command ends a transaction and saves its changes?", ["SELECT", "ROLLBACK", "COMMIT", "SAVEPOINT"], 2, "Correct answer: COMMIT."],
 ["lib-practice-166", "practice", "DBMS", "What does a foreign key reference?", "What does a foreign key reference?", ["A memory address", "A file extension", "A candidate key in a related or same table", "A CSS class"], 2, "Correct answer: A candidate key in a related or same table."],
 ["lib-practice-167", "practice", "DBMS", "What is a candidate key?", "What is a candidate key?", ["A table comment", "A minimal set of attributes that uniquely identifies a row", "A nullable random value", "Any duplicate attribute"], 1, "Correct answer: A minimal set of attributes that uniquely identifies a row."],
 ["lib-practice-168", "practice", "DBMS", "What does atomicity guarantee?", "What does atomicity guarantee?", ["All tables are identical", "Data never changes", "All queries run instantly", "All or none of a transaction's operations"], 3, "Correct answer: All or none of a transaction's operations."],
 ["lib-practice-169", "practice", "DBMS", "What does durability guarantee?", "What does durability guarantee?", ["No disk storage", "No concurrent users", "All queries are reversible", "Committed changes survive failures"], 3, "Correct answer: Committed changes survive failures."],
 ["lib-practice-170", "practice", "DBMS", "What does isolation address?", "What does isolation address?", ["CSS layout", "Database colors", "Interactions between concurrent transactions", "File names"], 2, "Correct answer: Interactions between concurrent transactions."],
 ["lib-practice-171", "practice", "DBMS", "Which normal form removes partial dependencies of non-prime attributes on candidate keys?", "Which normal form removes partial dependencies of non-prime attributes on candidate keys?", ["2NF", "No normalization", "4NF only", "1NF only"], 0, "Correct answer: 2NF."],
 ["lib-practice-172", "practice", "DBMS", "Which normal form requires atomic attribute values in the conventional relational model?", "Which normal form requires atomic attribute values in the conventional relational model?", ["2NF only", "1NF", "5NF only", "BCNF only"], 1, "Correct answer: 1NF."],
 ["lib-practice-173", "practice", "DBMS", "What is a database view?", "What is a database view?", ["A disk partition", "A named query representation", "A physical backup always", "An encryption key"], 1, "Correct answer: A named query representation."],
 ["lib-practice-174", "practice", "DBMS", "What is a deadlock?", "What is a deadlock?", ["A table alias", "Transactions waiting cyclically for resources", "A successful commit", "An empty result"], 1, "Correct answer: Transactions waiting cyclically for resources."],
 ["lib-practice-175", "practice", "DBMS", "What does a transaction rollback do?", "What does a transaction rollback do?", ["Undoes uncommitted changes", "Creates an index", "Deletes the database", "Renames the server"], 0, "Correct answer: Undoes uncommitted changes."],
 ["lib-practice-176", "practice", "DBMS", "What is referential integrity?", "What is referential integrity?", ["All text is uppercase", "Foreign key references remain valid", "All keys are random", "Rows are sorted"], 1, "Correct answer: Foreign key references remain valid."],
 ["lib-practice-177", "practice", "DBMS", "What is a database schema?", "What is a database schema?", ["A browser tab", "Definition of data structure and constraints", "A user's password", "Only current row values"], 1, "Correct answer: Definition of data structure and constraints."],
 ["lib-practice-178", "practice", "DBMS", "What does a composite key contain?", "What does a composite key contain?", ["Multiple attributes", "Only one mandatory integer", "A file path", "A single null value"], 0, "Correct answer: Multiple attributes."],
 ["lib-practice-179", "practice", "DBMS", "What is a functional dependency X to Y?", "What is a functional dependency X to Y?", ["X is always a foreign key", "Each X value determines one Y value", "Y is always null", "X and Y are independent"], 1, "Correct answer: Each X value determines one Y value."],
 ["lib-practice-180", "practice", "DBMS", "What is a database index trade-off?", "What is a database index trade-off?", ["No write costs ever", "No storage needed", "Extra storage and write maintenance for faster suitable reads", "Guaranteed faster every operation"], 2, "Correct answer: Extra storage and write maintenance for faster suitable reads."],
 ["lib-practice-181", "practice", "PHP", "Which symbol prefixes ordinary PHP variables?", "Which symbol prefixes ordinary PHP variables?", ["#", "@", "$", "%"], 2, "Correct answer: $."],
 ["lib-practice-182", "practice", "PHP", "Which operator concatenates strings?", "Which operator concatenates strings?", [".", "+", "::", "&"], 0, "Correct answer: .."],
 ["lib-practice-183", "practice", "PHP", "Which statement outputs text?", "Which statement outputs text?", ["console.log", "echo", "printline", "cout"], 1, "Correct answer: echo."],
 ["lib-practice-184", "practice", "PHP", "Which superglobal contains POST form data?", "Which superglobal contains POST form data?", ["$_FILES only", "$_SERVER only", "$_POST", "$_GET"], 2, "Correct answer: $_POST."],
 ["lib-practice-185", "practice", "PHP", "Which superglobal contains query-string parameters?", "Which superglobal contains query-string parameters?", ["$_SESSION only", "$_GET", "$_POST", "$_COOKIE only"], 1, "Correct answer: $_GET."],
 ["lib-practice-186", "practice", "PHP", "Which function starts or resumes a session?", "Which function starts or resumes a session?", ["start_session", "session_start", "setcookie only", "session_open always"], 1, "Correct answer: session_start."],
 ["lib-practice-187", "practice", "PHP", "Which operator tests identical type and value?", "Which operator tests identical type and value?", ["==", "<>", "=", "==="], 3, "Correct answer: ===."],
 ["lib-practice-188", "practice", "PHP", "Which function counts array elements?", "Which function counts array elements?", ["sizeofString", "length", "array_length", "count"], 3, "Correct answer: count."],
 ["lib-practice-189", "practice", "PHP", "Which statement declares a function?", "Which statement declares a function?", ["method only", "func", "function", "def"], 2, "Correct answer: function."],
 ["lib-practice-190", "practice", "PHP", "Which function converts a PHP value to JSON text?", "Which function converts a PHP value to JSON text?", ["json_decode", "json_encode", "parse_json", "serialize only"], 1, "Correct answer: json_encode."],
 ["lib-practice-191", "practice", "PHP", "Which function hashes a password using a suitable password algorithm?", "Which function hashes a password using a suitable password algorithm?", ["md5 alone", "base64_encode", "str_rot13", "password_hash"], 3, "Correct answer: password_hash."],
 ["lib-practice-192", "practice", "PHP", "Which construct checks if a variable is set and not null?", "Which construct checks if a variable is set and not null?", ["isset", "defined only", "is_null only", "empty only"], 0, "Correct answer: isset."],
 ["lib-practice-193", "practice", "PHP", "Which loop commonly iterates array values?", "Which loop commonly iterates array values?", ["repeat only", "forEach()", "foreach", "loop only"], 2, "Correct answer: foreach."],
 ["lib-practice-194", "practice", "PHP", "Which keyword imports a trait into a class?", "Which keyword imports a trait into a class?", ["extends", "use", "include only", "implements"], 1, "Correct answer: use."],
 ["lib-practice-195", "practice", "PHP", "Which function escapes HTML special characters for text output?", "Which function escapes HTML special characters for text output?", ["json_decode", "urlencode", "htmlspecialchars", "strtolower"], 2, "Correct answer: htmlspecialchars."],
 ["lib-practice-196", "practice", "MySQLi", "What does MySQLi provide?", "What does MySQLi provide?", ["A Python package", "A CSS library", "A Java runtime", "A PHP interface to MySQL"], 3, "Correct answer: A PHP interface to MySQL."],
 ["lib-practice-197", "practice", "MySQLi", "Which class creates an object-oriented MySQLi connection?", "Which class creates an object-oriented MySQLi connection?", ["MySQLConnection only", "mysqli", "PDO only", "Database only"], 1, "Correct answer: mysqli."],
 ["lib-practice-198", "practice", "MySQLi", "Which method prepares a parameterized statement?", "Which method prepares a parameterized statement?", ["prepare", "fetch_assoc", "execute only", "close only"], 0, "Correct answer: prepare."],
 ["lib-practice-199", "practice", "MySQLi", "Which placeholder is used in MySQLi prepared SQL?", "Which placeholder is used in MySQLi prepared SQL?", ["%s only", "?", "${value}", ":named only"], 1, "Correct answer: ?."],
 ["lib-practice-200", "practice", "MySQLi", "Which method binds values to placeholders?", "Which method binds values to placeholders?", ["bindValue", "fetch_assoc", "store_result only", "bind_param"], 3, "Correct answer: bind_param."],
 ["lib-practice-201", "practice", "MySQLi", "Which type character binds an integer with bind_param?", "Which type character binds an integer with bind_param?", ["d", "s", "i", "b"], 2, "Correct answer: i."],
 ["lib-practice-202", "practice", "MySQLi", "Which type character binds a string with bind_param?", "Which type character binds a string with bind_param?", ["b", "s", "d", "i"], 1, "Correct answer: s."],
 ["lib-practice-203", "practice", "MySQLi", "Which method runs a prepared statement?", "Which method runs a prepared statement?", ["fetch", "close", "execute", "prepare only"], 2, "Correct answer: execute."],
 ["lib-practice-204", "practice", "MySQLi", "Which method retrieves a result row as an associative array?", "Which method retrieves a result row as an associative array?", ["num_rows", "affected_rows", "fetch_row only", "fetch_assoc"], 3, "Correct answer: fetch_assoc."],
 ["lib-practice-205", "practice", "MySQLi", "Which property reports rows in a buffered result?", "Which property reports rows in a buffered result?", ["insert_id", "field_count only", "affected_rows", "num_rows"], 3, "Correct answer: num_rows."],
 ["lib-practice-206", "practice", "MySQLi", "Which connection property exposes the last generated auto-increment ID?", "Which connection property exposes the last generated auto-increment ID?", ["connect_error", "num_rows", "insert_id", "errno"], 2, "Correct answer: insert_id."],
 ["lib-practice-207", "practice", "MySQLi", "Which method chooses a connection character set?", "Which method chooses a connection character set?", ["charset_set", "select_db only", "set_charset", "set_encoding only"], 2, "Correct answer: set_charset."],
 ["lib-practice-208", "practice", "MySQLi", "Which method starts an explicit transaction?", "Which method starts an explicit transaction?", ["begin_transaction", "start_query", "commit", "rollback"], 0, "Correct answer: begin_transaction."],
 ["lib-practice-209", "practice", "MySQLi", "Which method saves a transaction?", "Which method saves a transaction?", ["rollback", "commit", "close always", "prepare"], 1, "Correct answer: commit."],
 ["lib-practice-210", "practice", "MySQLi", "Why use parameterized statements?", "Why use parameterized statements?", ["Separate SQL structure from untrusted values", "Make passwords public", "Guarantee authorization automatically", "Disable constraints"], 0, "Correct answer: Separate SQL structure from untrusted values."],
 ["lib-practice-211", "practice", "HTML & CSS", "Which HTML element defines a hyperlink?", "Which HTML element defines a hyperlink?", ["img", "link only", "a", "p"], 2, "Correct answer: a."],
 ["lib-practice-212", "practice", "HTML & CSS", "Which attribute gives alternative text to an image?", "Which attribute gives alternative text to an image?", ["href", "alt", "srcset only", "title only"], 1, "Correct answer: alt."],
 ["lib-practice-213", "practice", "HTML & CSS", "Which semantic element represents navigation?", "Which semantic element represents navigation?", ["b", "span", "em", "nav"], 3, "Correct answer: nav."],
 ["lib-practice-214", "practice", "HTML & CSS", "Which attribute associates a label with an input ID?", "Which attribute associates a label with an input ID?", ["class", "name", "href", "for"], 3, "Correct answer: for."],
 ["lib-practice-215", "practice", "HTML & CSS", "Which input type masks password characters?", "Which input type masks password characters?", ["password", "email", "text", "hidden only"], 0, "Correct answer: password."],
 ["lib-practice-216", "practice", "HTML & CSS", "Which CSS property changes text color?", "Which CSS property changes text color?", ["background-color", "display", "color", "font-size"], 2, "Correct answer: color."],
 ["lib-practice-217", "practice", "HTML & CSS", "Which CSS property controls internal spacing?", "Which CSS property controls internal spacing?", ["margin", "padding", "outline", "z-index"], 1, "Correct answer: padding."],
 ["lib-practice-218", "practice", "HTML & CSS", "Which CSS property controls external spacing?", "Which CSS property controls external spacing?", ["padding", "margin", "font-weight", "opacity"], 1, "Correct answer: margin."],
 ["lib-practice-219", "practice", "HTML & CSS", "Which CSS layout creates a flexible one-dimensional layout?", "Which CSS layout creates a flexible one-dimensional layout?", ["table only", "float only", "position fixed only", "flexbox"], 3, "Correct answer: flexbox."],
 ["lib-practice-220", "practice", "HTML & CSS", "Which CSS layout is designed for rows and columns?", "Which CSS layout is designed for rows and columns?", ["float only", "block only", "inline only", "grid"], 3, "Correct answer: grid."],
 ["lib-practice-221", "practice", "HTML & CSS", "Which unit is relative to the root element font size?", "Which unit is relative to the root element font size?", ["px", "vh", "rem", "vw"], 2, "Correct answer: rem."],
 ["lib-practice-222", "practice", "HTML & CSS", "Which selector matches a class named card?", "Which selector matches a class named card?", [".card", "#card", "card only", "*card"], 0, "Correct answer: .card."],
 ["lib-practice-223", "practice", "HTML & CSS", "Which selector matches an ID named header?", "Which selector matches an ID named header?", ["#header", "header only", "@header", ".header"], 0, "Correct answer: #header."],
 ["lib-practice-224", "practice", "HTML & CSS", "Which CSS rule applies styles based on viewport conditions?", "Which CSS rule applies styles based on viewport conditions?", ["@import only", "@media", "@font-face", "@keyframes"], 1, "Correct answer: @media."],
 ["lib-practice-225", "practice", "HTML & CSS", "Which CSS property specifies how overflowing content is handled?", "Which CSS property specifies how overflowing content is handled?", ["font-family", "color", "display only", "overflow"], 3, "Correct answer: overflow."],
 ["lib-practice-226", "practice", "Data structures & algorithms", "Which data structure removes the earliest inserted item first?", "Which data structure removes the earliest inserted item first?", ["Queue", "Set", "Stack", "Heap always"], 0, "Correct answer: Queue."],
 ["lib-practice-227", "practice", "Data structures & algorithms", "Which search requires sorted data for its usual array implementation?", "Which search requires sorted data for its usual array implementation?", ["Breadth-first search", "Binary search", "Linear search", "Depth-first search"], 1, "Correct answer: Binary search."],
 ["lib-practice-228", "practice", "Data structures & algorithms", "What is the worst-case time complexity of binary search on a sorted array?", "What is the worst-case time complexity of binary search on a sorted array?", ["O(2^n)", "O(n²)", "O(log n)", "O(n)"], 2, "Correct answer: O(log n)."],
 ["lib-practice-229", "practice", "Data structures & algorithms", "Which traversal uses a queue to visit a graph level by level?", "Which traversal uses a queue to visit a graph level by level?", ["Binary search", "Depth-first search", "Selection sort", "Breadth-first search"], 3, "Correct answer: Breadth-first search."],
 ["lib-practice-230", "practice", "Data structures & algorithms", "Which traversal is commonly implemented using recursion or a stack?", "Which traversal is commonly implemented using recursion or a stack?", ["Linear probing", "Breadth-first search only", "Bubble sort", "Depth-first search"], 3, "Correct answer: Depth-first search."],
 ["lib-practice-231", "practice", "Data structures & algorithms", "Which structure stores items with priorities and efficiently accesses the minimum or maximum?", "Which structure stores items with priorities and efficiently accesses the minimum or maximum?", ["Linked list always", "FIFO queue", "Heap", "Unsorted array only"], 2, "Correct answer: Heap."],
 ["lib-practice-232", "practice", "Data structures & algorithms", "Which sorting algorithm partitions around a pivot?", "Which sorting algorithm partitions around a pivot?", ["Counting sort", "Merge sort", "Quicksort", "Insertion sort"], 2, "Correct answer: Quicksort."],
 ["lib-practice-233", "practice", "Data structures & algorithms", "Which algorithm merges sorted subarrays?", "Which algorithm merges sorted subarrays?", ["Merge sort", "Bubble sort", "Linear search", "Selection sort"], 0, "Correct answer: Merge sort."],
 ["lib-practice-234", "practice", "Data structures & algorithms", "What does a hash collision mean?", "What does a hash collision mean?", ["An array is empty", "A key is always null", "Different keys map to the same hash bucket", "Every key is unique in its hash value"], 2, "Correct answer: Different keys map to the same hash bucket."],
 ["lib-practice-235", "practice", "Data structures & algorithms", "Which tree traversal visits left subtree then root then right subtree?", "Which tree traversal visits left subtree then root then right subtree?", ["Postorder", "Level order", "Inorder", "Preorder"], 2, "Correct answer: Inorder."],
 ["lib-practice-236", "practice", "Data structures & algorithms", "Which list allows traversal in both directions via links?", "Which list allows traversal in both directions via links?", ["Doubly linked list", "Stack only", "Circular queue only", "Singly linked list"], 0, "Correct answer: Doubly linked list."],
 ["lib-practice-237", "practice", "Data structures & algorithms", "What is a graph edge?", "What is a graph edge?", ["A connection between vertices", "A vertex label only", "A heap root", "A sorting pass"], 0, "Correct answer: A connection between vertices."],
 ["lib-practice-238", "practice", "Data structures & algorithms", "Which notation expresses an asymptotic upper bound?", "Which notation expresses an asymptotic upper bound?", ["ASCII", "Big O", "Theta only", "Big Omega only"], 1, "Correct answer: Big O."],
 ["lib-practice-239", "practice", "Data structures & algorithms", "Which design technique solves overlapping subproblems and stores their answers?", "Which design technique solves overlapping subproblems and stores their answers?", ["Random guessing", "Linear probing", "Dynamic programming", "Unstructured recursion only"], 2, "Correct answer: Dynamic programming."],
 ["lib-practice-240", "practice", "Data structures & algorithms", "Which algorithm finds shortest paths from one source in a graph with nonnegative edge weights?", "Which algorithm finds shortest paths from one source in a graph with nonnegative edge weights?", ["Bubble sort", "Kruskal's algorithm", "Binary search", "Dijkstra's algorithm"], 3, "Correct answer: Dijkstra's algorithm."],
 ["lib-coding-001", "coding", "C", "C: output challenge 01", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nprintf(\"%d\", 17 % 5);", ["2", "5", "3", "12"], 0, "Correct answer: 2."],
 ["lib-coding-002", "coding", "C", "C: output challenge 02", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint a[]={4,8,12}; printf(\"%d\", a[2]);", ["12", "4", "0", "8"], 0, "Correct answer: 12."],
 ["lib-coding-003", "coding", "C", "C: output challenge 03", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=5; printf(\"%d\", ++x);", ["5", "7", "6", "4"], 2, "Correct answer: 6."],
 ["lib-coding-004", "coding", "C", "C: output challenge 04", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=3; int *p=&x; *p=9; printf(\"%d\",x);", ["0", "3", "Undefined", "9"], 3, "Correct answer: 9."],
 ["lib-coding-005", "coding", "C", "C: output challenge 05", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nchar s[]=\"abc\"; printf(\"%zu\",sizeof s);", ["3", "1", "4", "8"], 2, "Correct answer: 4."],
 ["lib-coding-006", "coding", "C", "C: output challenge 06", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nprintf(\"%zu\",strlen(\"hello\"));", ["5", "6", "4", "0"], 0, "Correct answer: 5."],
 ["lib-coding-007", "coding", "C", "C: output challenge 07", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint s=0; for(int i=0;i<5;i+=2) s+=i; printf(\"%d\",s);", ["4", "6", "10", "9"], 1, "Correct answer: 6."],
 ["lib-coding-008", "coding", "C", "C: output challenge 08", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=7; printf(\"%d\", x>5 ? 10 : 20);", ["7", "10", "20", "1"], 1, "Correct answer: 10."],
 ["lib-coding-009", "coding", "C", "C: output challenge 09", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=0; while(x<3) x++; printf(\"%d\",x);", ["2", "3", "4", "0"], 1, "Correct answer: 3."],
 ["lib-coding-010", "coding", "C", "C: output challenge 10", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint a=6,b=3; printf(\"%d\", a & b);", ["5", "7", "3", "2"], 3, "Correct answer: 2."],
 ["lib-coding-011", "coding", "C", "C: output challenge 11", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint a=2; printf(\"%d\", a << 2);", ["2", "16", "8", "4"], 2, "Correct answer: 8."],
 ["lib-coding-012", "coding", "C", "C: output challenge 12", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint a[4]={7}; printf(\"%d\",a[3]);", ["4", "Undefined", "0", "7"], 2, "Correct answer: 0."],
 ["lib-coding-013", "coding", "C", "C: output challenge 13", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nprintf(\"%d\", (3>2) && (4<1));", ["1", "3", "4", "0"], 3, "Correct answer: 0."],
 ["lib-coding-014", "coding", "C", "C: output challenge 14", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=2; switch(x){case 2:x+=3;break;default:x=0;} printf(\"%d\",x);", ["5", "0", "3", "2"], 0, "Correct answer: 5."],
 ["lib-coding-015", "coding", "C", "C: output challenge 15", "Assume C99 or later, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=10; do {x--;} while(x>10); printf(\"%d\",x);", ["0", "9", "11", "10"], 1, "Correct answer: 9."],
 ["lib-coding-016", "coding", "C++", "C++: output challenge 01", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::vector<int> v{1,2,3}; v.push_back(4); std::cout << v.size();", ["5", "4", "3", "12"], 1, "Correct answer: 4."],
 ["lib-coding-017", "coding", "C++", "C++: output challenge 02", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::string s=\"hello\"; std::cout << s.substr(1,3);", ["llo", "hel", "ello", "ell"], 3, "Correct answer: ell."],
 ["lib-coding-018", "coding", "C++", "C++: output challenge 03", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::set<int> s{3,1,3,2}; std::cout << s.size();", ["1", "3", "2", "4"], 1, "Correct answer: 3."],
 ["lib-coding-019", "coding", "C++", "C++: output challenge 04", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::map<std::string,int> m{{\"a\",2}}; m[\"b\"]=5; std::cout << m[\"b\"];", ["2", "Error", "0", "5"], 3, "Correct answer: 5."],
 ["lib-coding-020", "coding", "C++", "C++: output challenge 05", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint x=4; int& r=x; r=8; std::cout << x;", ["Error", "0", "8", "4"], 2, "Correct answer: 8."],
 ["lib-coding-021", "coding", "C++", "C++: output challenge 06", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::vector<int> v{3,1,2}; std::sort(v.begin(),v.end()); std::cout << v.front();", ["2", "0", "3", "1"], 3, "Correct answer: 1."],
 ["lib-coding-022", "coding", "C++", "C++: output challenge 07", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::cout << (7/2.0);", ["3.5", "3", "7", "4"], 0, "Correct answer: 3.5."],
 ["lib-coding-023", "coding", "C++", "C++: output challenge 08", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::stack<int> s; s.push(1);s.push(4);std::cout << s.top();", ["4", "2", "0", "1"], 0, "Correct answer: 4."],
 ["lib-coding-024", "coding", "C++", "C++: output challenge 09", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::queue<int> q; q.push(5);q.push(8);q.pop();std::cout << q.front();", ["5", "0", "8", "2"], 2, "Correct answer: 8."],
 ["lib-coding-025", "coding", "C++", "C++: output challenge 10", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::string s=\"ab\";s+=\"cd\";std::cout << s;", ["abcd", "cd", "ab", "ab cd"], 0, "Correct answer: abcd."],
 ["lib-coding-026", "coding", "C++", "C++: output challenge 11", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::cout << std::max(6,9);", ["15", "3", "9", "6"], 2, "Correct answer: 9."],
 ["lib-coding-027", "coding", "C++", "C++: output challenge 12", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::array<int,3> a{2,4,6}; std::cout << a.back();", ["6", "2", "4", "3"], 0, "Correct answer: 6."],
 ["lib-coding-028", "coding", "C++", "C++: output challenge 13", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nint n=3; auto f=[n](){return n*2;}; n=10; std::cout << f();", ["6", "3", "20", "10"], 0, "Correct answer: 6."],
 ["lib-coding-029", "coding", "C++", "C++: output challenge 14", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::pair<int,int> p{4,7}; std::cout << p.second;", ["4", "7", "2", "11"], 1, "Correct answer: 7."],
 ["lib-coding-030", "coding", "C++", "C++: output challenge 15", "Assume C++17, required standard headers, and this snippet inside main.\nWhat is the output?\n\nstd::vector<int> v{5,6,7};v.pop_back();std::cout << v.back();", ["6", "2", "5", "7"], 0, "Correct answer: 6."],
 ["lib-coding-031", "coding", "Java", "Java: output challenge 01", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(9 / 4);", ["3", "2.25", "2", "4"], 2, "Correct answer: 2."],
 ["lib-coding-032", "coding", "Java", "Java: output challenge 02", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(\"abc\".substring(1));", ["c", "bc", "abc", "ab"], 1, "Correct answer: bc."],
 ["lib-coding-033", "coding", "Java", "Java: output challenge 03", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(Math.max(4, 7));", ["7", "3", "4", "11"], 0, "Correct answer: 7."],
 ["lib-coding-034", "coding", "Java", "Java: output challenge 04", "Assume this snippet is inside main.\nWhat is the output?\n\nint n=5; System.out.println(n++);", ["0", "5", "6", "4"], 1, "Correct answer: 5."],
 ["lib-coding-035", "coding", "Java", "Java: output challenge 05", "Assume this snippet is inside main.\nWhat is the output?\n\nint[] a=new int[3]; System.out.println(a[1]);", ["1", "null", "Error", "0"], 3, "Correct answer: 0."],
 ["lib-coding-036", "coding", "Java", "Java: output challenge 06", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(\"Hi\".equals(new String(\"Hi\")));", ["false", "Error", "Hi", "true"], 3, "Correct answer: true."],
 ["lib-coding-037", "coding", "Java", "Java: output challenge 07", "Assume this snippet is inside main.\nWhat is the output?\n\nStringBuilder s=new StringBuilder(\"ab\"); s.append(\"c\");System.out.println(s);", ["abc", "ab", "c", "Error"], 0, "Correct answer: abc."],
 ["lib-coding-038", "coding", "Java", "Java: output challenge 08", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(Integer.parseInt(\"42\")+1);", ["Error", "43", "42", "421"], 1, "Correct answer: 43."],
 ["lib-coding-039", "coding", "Java", "Java: output challenge 09", "Assume this snippet is inside main.\nWhat is the output?\n\nint s=0; for(int i=1;i<=3;i++) s+=i;System.out.println(s);", ["6", "9", "0", "3"], 0, "Correct answer: 6."],
 ["lib-coding-040", "coding", "Java", "Java: output challenge 10", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(10 % 3);", ["10", "0", "1", "3"], 2, "Correct answer: 1."],
 ["lib-coding-041", "coding", "Java", "Java: output challenge 11", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(\"java\".toUpperCase(java.util.Locale.ROOT));", ["Java", "java", "JAVA", "Error"], 2, "Correct answer: JAVA."],
 ["lib-coding-042", "coding", "Java", "Java: output challenge 12", "Assume this snippet is inside main.\nWhat is the output?\n\njava.util.ArrayList<Integer> a=new java.util.ArrayList<>();a.add(4);a.add(8);System.out.println(a.size());", ["8", "4", "2", "0"], 2, "Correct answer: 2."],
 ["lib-coding-043", "coding", "Java", "Java: output challenge 13", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(Boolean.parseBoolean(\"TRUE\"));", ["true", "Error", "TRUE", "false"], 0, "Correct answer: true."],
 ["lib-coding-044", "coding", "Java", "Java: output challenge 14", "Assume this snippet is inside main.\nWhat is the output?\n\nSystem.out.println(Math.abs(-7));", ["0", "7", "-7", "Error"], 1, "Correct answer: 7."],
 ["lib-coding-045", "coding", "Java", "Java: output challenge 15", "Assume this snippet is inside main.\nWhat is the output?\n\nint n=8;System.out.println(n>=10 ? \"A\" : \"B\");", ["B", "A", "false", "8"], 0, "Correct answer: B."],
 ["lib-coding-046", "coding", "Python", "Python: output challenge 01", "Assume Python 3.\nWhat is the output?\n\nprint(17 // 4)", ["4", "1", "4.25", "5"], 0, "Correct answer: 4."],
 ["lib-coding-047", "coding", "Python", "Python: output challenge 02", "Assume Python 3.\nWhat is the output?\n\nprint(2 ** 3)", ["6", "8", "9", "5"], 1, "Correct answer: 8."],
 ["lib-coding-048", "coding", "Python", "Python: output challenge 03", "Assume Python 3.\nWhat is the output?\n\nprint('python'[1:4])", ["ytho", "yth", "tho", "pyt"], 1, "Correct answer: yth."],
 ["lib-coding-049", "coding", "Python", "Python: output challenge 04", "Assume Python 3.\nWhat is the output?\n\nprint([1,2,3][-1])", ["3", "2", "Error", "1"], 0, "Correct answer: 3."],
 ["lib-coding-050", "coding", "Python", "Python: output challenge 05", "Assume Python 3.\nWhat is the output?\n\nprint(len(set([1,2,1,3])))", ["4", "3", "2", "1"], 1, "Correct answer: 3."],
 ["lib-coding-051", "coding", "Python", "Python: output challenge 06", "Assume Python 3.\nWhat is the output?\n\nprint({'a':5}.get('b',9))", ["None", "Error", "5", "9"], 3, "Correct answer: 9."],
 ["lib-coding-052", "coding", "Python", "Python: output challenge 07", "Assume Python 3.\nWhat is the output?\n\nprint(sum([n*n for n in range(3)]))", ["14", "9", "6", "5"], 3, "Correct answer: 5."],
 ["lib-coding-053", "coding", "Python", "Python: output challenge 08", "Assume Python 3.\nWhat is the output?\n\nprint('a,b,c'.split(',')[1])", ["Error", "c", "b", "a"], 2, "Correct answer: b."],
 ["lib-coding-054", "coding", "Python", "Python: output challenge 09", "Assume Python 3.\nWhat is the output?\n\nprint(bool([]))", ["False", "True", "0", "Error"], 0, "Correct answer: False."],
 ["lib-coding-055", "coding", "Python", "Python: output challenge 10", "Assume Python 3.\nWhat is the output?\n\nprint('xy' * 3)", ["Error", "xyxyxy", "xy3", "xxx"], 1, "Correct answer: xyxyxy."],
 ["lib-coding-056", "coding", "Python", "Python: output challenge 11", "Assume Python 3.\nWhat is the output?\n\nprint(list(range(2,8,2)))", ["[4, 6]", "[2, 3, 4]", "[2, 4, 6]", "[2, 4, 6, 8]"], 2, "Correct answer: [2, 4, 6]."],
 ["lib-coding-057", "coding", "Python", "Python: output challenge 12", "Assume Python 3.\nWhat is the output?\n\na=[3,1,2]; a.sort(); print(a)", ["None", "[3, 1, 2]", "[3, 2, 1]", "[1, 2, 3]"], 3, "Correct answer: [1, 2, 3]."],
 ["lib-coding-058", "coding", "Python", "Python: output challenge 13", "Assume Python 3.\nWhat is the output?\n\nprint('hello'.count('l'))", ["1", "3", "0", "2"], 3, "Correct answer: 2."],
 ["lib-coding-059", "coding", "Python", "Python: output challenge 14", "Assume Python 3.\nWhat is the output?\n\nprint(tuple([1,2]))", ["{1, 2}", "[1, 2]", "(1, 2)", "Error"], 2, "Correct answer: (1, 2)."],
 ["lib-coding-060", "coding", "Python", "Python: output challenge 15", "Assume Python 3.\nWhat is the output?\n\nprint(max([3,7,2])-min([3,7,2]))", ["2", "4", "5", "7"], 2, "Correct answer: 5."],
 ["lib-coding-061", "coding", "JavaScript", "JavaScript: output challenge 01", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(typeof 42);", ["object", "string", "number", "integer"], 2, "Correct answer: number."],
 ["lib-coding-062", "coding", "JavaScript", "JavaScript: output challenge 02", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log([1,2,3].filter(n=>n>1).length);", ["0", "1", "2", "3"], 2, "Correct answer: 2."],
 ["lib-coding-063", "coding", "JavaScript", "JavaScript: output challenge 03", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log([2,3,4].reduce((a,b)=>a+b,0));", ["0", "6", "24", "9"], 3, "Correct answer: 9."],
 ["lib-coding-064", "coding", "JavaScript", "JavaScript: output challenge 04", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log('abc'.slice(1));", ["c", "ab", "bc", "abc"], 2, "Correct answer: bc."],
 ["lib-coding-065", "coding", "JavaScript", "JavaScript: output challenge 05", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(Number('7')+2);", ["NaN", "72", "9", "7"], 2, "Correct answer: 9."],
 ["lib-coding-066", "coding", "JavaScript", "JavaScript: output challenge 06", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log([10,20,30].includes(20));", ["false", "true", "20", "undefined"], 1, "Correct answer: true."],
 ["lib-coding-067", "coding", "JavaScript", "JavaScript: output challenge 07", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(Object.keys({x:1,y:2}).length);", ["3", "0", "1", "2"], 3, "Correct answer: 2."],
 ["lib-coding-068", "coding", "JavaScript", "JavaScript: output challenge 08", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(Math.floor(4.9));", ["5", "4.9", "4", "0"], 2, "Correct answer: 4."],
 ["lib-coding-069", "coding", "JavaScript", "JavaScript: output challenge 09", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(Boolean(''));", ["null", "true", "undefined", "false"], 3, "Correct answer: false."],
 ["lib-coding-070", "coding", "JavaScript", "JavaScript: output challenge 10", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(0 ?? 5);", ["undefined", "0", "5", "null"], 1, "Correct answer: 0."],
 ["lib-coding-071", "coding", "JavaScript", "JavaScript: output challenge 11", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log([1,2,3].slice(0,2).join('-'));", ["2-3", "0-1", "1-2", "1-2-3"], 2, "Correct answer: 1-2."],
 ["lib-coding-072", "coding", "JavaScript", "JavaScript: output challenge 12", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(new Set([1,1,2]).size);", ["0", "3", "1", "2"], 3, "Correct answer: 2."],
 ["lib-coding-073", "coding", "JavaScript", "JavaScript: output challenge 13", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log(JSON.parse('{\"x\":3}').x);", ["x", "undefined", "3", "Error"], 2, "Correct answer: 3."],
 ["lib-coding-074", "coding", "JavaScript", "JavaScript: output challenge 14", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log('5'+2);", ["NaN", "7", "10", "52"], 3, "Correct answer: 52."],
 ["lib-coding-075", "coding", "JavaScript", "JavaScript: output challenge 15", "Assume modern JavaScript.\nWhat is the output?\n\nconsole.log([4,8].find(n=>n>5));", ["undefined", "4", "true", "8"], 3, "Correct answer: 8."],
 ["lib-coding-076", "coding", "TypeScript", "With strict type checking, what happens for let n: number = '5'; ?", "With strict type checking, what happens for let n: number = '5'; ?", ["string converts to number automatically", "Type error", "n becomes undefined", "Valid number declaration"], 1, "Correct answer: Type error."],
 ["lib-coding-077", "coding", "TypeScript", "What does const x: string = 'abc'; x.length evaluate to?", "What does const x: string = 'abc'; x.length evaluate to?", ["abc", "3", "Type error", "4"], 1, "Correct answer: 3."],
 ["lib-coding-078", "coding", "TypeScript", "What is the inferred type of let x = 10; ?", "What is the inferred type of let x = 10; ?", ["boolean", "never", "number", "string"], 2, "Correct answer: number."],
 ["lib-coding-079", "coding", "TypeScript", "Which value fits type User = {name:string}; ?", "Which value fits type User = {name:string}; ?", ["{}", "{name:'Asha'}", "{name:5}", "{user:'Asha'}"], 1, "Correct answer: {name:'Asha'}."],
 ["lib-coding-080", "coding", "TypeScript", "For let v: string | number = 3; what does typeof v return at runtime?", "For let v: string | number = 3; what does typeof v return at runtime?", ["number", "string", "union", "undefined"], 0, "Correct answer: number."],
 ["lib-coding-081", "coding", "TypeScript", "For type T = keyof {x:number;y:string}, which literal is assignable to T?", "For type T = keyof {x:number;y:string}, which literal is assignable to T?", ["42", "'z'", "'number'", "'x'"], 3, "Correct answer: 'x'."],
 ["lib-coding-082", "coding", "TypeScript", "Given function f<T>(x:T):T{return x}, what value does f(7) return?", "Given function f<T>(x:T):T{return x}, what value does f(7) return?", ["Type error", "7", "'7'", "undefined"], 1, "Correct answer: 7."],
 ["lib-coding-083", "coding", "TypeScript", "With strictNullChecks enabled, can null be assigned to a plain string variable?", "With strictNullChecks enabled, can null be assigned to a plain string variable?", ["Yes always", "Only inside a function", "No", "Only if string is empty"], 2, "Correct answer: No."],
 ["lib-coding-084", "coding", "TypeScript", "Given type T={a:number;b:string}, which value fits Partial<T>?", "Given type T={a:number;b:string}, which value fits Partial<T>?", ["null under strict mode", "{b:5}", "{}", "{a:'x'}"], 2, "Correct answer: {}."],
 ["lib-coding-085", "coding", "TypeScript", "What happens at type-check time for const r: readonly number[]=[1]; r.push(2); ?", "What happens at type-check time for const r: readonly number[]=[1]; r.push(2); ?", ["Returns false", "Adds 2 with no error", "Type error", "Changes array to string"], 2, "Correct answer: Type error."],
 ["lib-coding-086", "coding", "TypeScript", "For const a: [string,number]=['x',5], what is a[1]?", "For const a: [string,number]=['x',5], what is a[1]?", ["x", "5", "undefined", "Type error"], 1, "Correct answer: 5."],
 ["lib-coding-087", "coding", "TypeScript", "For let v: unknown='abc'; if(typeof v==='string') console.log(v.length); what prints?", "For let v: unknown='abc'; if(typeof v==='string') console.log(v.length); what prints?", ["3", "undefined", "abc", "Type error"], 0, "Correct answer: 3."],
 ["lib-coding-088", "coding", "TypeScript", "Which declaration accepts only the two literal values 'open' and 'closed'?", "Which declaration accepts only the two literal values 'open' and 'closed'?", ["type S = string;", "type S = number;", "type S = boolean;", "type S = 'open' | 'closed';"], 3, "Correct answer: type S = 'open' | 'closed';."],
 ["lib-coding-089", "coding", "TypeScript", "What does function twice(n:number):number{return n*2} return for twice(6)?", "What does function twice(n:number):number{return n*2} return for twice(6)?", ["12", "66", "6", "Type error"], 0, "Correct answer: 12."],
 ["lib-coding-090", "coding", "TypeScript", "With no errors, what remains at runtime of an interface User {name:string}?", "With no errors, what remains at runtime of an interface User {name:string}?", ["An HTML element", "No runtime interface object", "An SQL table", "A constructor named User"], 1, "Correct answer: No runtime interface object."],
 ["lib-coding-091", "coding", "React", "Given function Title(){return <h1>Hello</h1>}, what text does <Title/> display?", "Given function Title(){return <h1>Hello</h1>}, what text does <Title/> display?", ["Hello", "Title", "Nothing", "h1"], 0, "Correct answer: Hello."],
 ["lib-coding-092", "coding", "React", "Given function G({name}){return <p>{name}</p>}, what text does <G name=\"Asha\"/> display?", "Given function G({name}){return <p>{name}</p>}, what text does <G name=\"Asha\"/> display?", ["undefined", "name", "G", "Asha"], 3, "Correct answer: Asha."],
 ["lib-coding-093", "coding", "React", "What is rendered by <div>{2+3}</div>?", "What is rendered by <div>{2+3}</div>?", ["undefined", "23", "5", "2+3"], 2, "Correct answer: 5."],
 ["lib-coding-094", "coding", "React", "For const [n,setN]=useState(0), what is n on first render?", "For const [n,setN]=useState(0), what is n on first render?", ["null", "1", "undefined", "0"], 3, "Correct answer: 0."],
 ["lib-coding-095", "coding", "React", "For n initially 2, one click calls setN(v=>v+1). What is n on the next render?", "For n initially 2, one click calls setN(v=>v+1). What is n on the next render?", ["1", "2", "3", "4"], 2, "Correct answer: 3."],
 ["lib-coding-096", "coding", "React", "For n initially 0, one handler calls setN(v=>v+1) twice. What is the next value?", "For n initially 0, one handler calls setN(v=>v+1) twice. What is the next value?", ["1", "Error", "2", "0"], 2, "Correct answer: 2."],
 ["lib-coding-097", "coding", "React", "What does {false && <p>Hi</p>} render inside a component?", "What does {false && <p>Hi</p>} render inside a component?", ["Hi", "An error", "No paragraph", "false text"], 2, "Correct answer: No paragraph."],
 ["lib-coding-098", "coding", "React", "What text does <p>{true ? 'Yes' : 'No'}</p> render?", "What text does <p>{true ? 'Yes' : 'No'}</p> render?", ["No", "true", "undefined", "Yes"], 3, "Correct answer: Yes."],
 ["lib-coding-099", "coding", "React", "How many li elements result from [1,2,3].map(n=><li key={n}>{n}</li>)?", "How many li elements result from [1,2,3].map(n=><li key={n}>{n}</li>)?", ["0", "1", "3", "2"], 2, "Correct answer: 3."],
 ["lib-coding-100", "coding", "React", "What does <input value=\"ABC\" readOnly /> display in the input?", "What does <input value=\"ABC\" readOnly /> display in the input?", ["value", "readOnly", "ABC", "Nothing"], 2, "Correct answer: ABC."],
 ["lib-coding-101", "coding", "React", "For const ref=useRef(5), what is ref.current on initial render?", "For const ref=useRef(5), what is ref.current on initial render?", ["5", "An array", "null", "undefined"], 0, "Correct answer: 5."],
 ["lib-coding-102", "coding", "React", "Given <button onClick={handleClick}>Save</button>, when is handleClick normally invoked?", "Given <button onClick={handleClick}>Save</button>, when is handleClick normally invoked?", ["When CSS loads", "On a click", "Every second", "While parsing JSX always"], 1, "Correct answer: On a click."],
 ["lib-coding-103", "coding", "React", "For a useEffect setup with [] dependencies, ignoring development Strict Mode, when does it first run?", "For a useEffect setup with [] dependencies, ignoring development Strict Mode, when does it first run?", ["After initial commit", "On every click only", "Before JSX evaluation", "Never"], 0, "Correct answer: After initial commit."],
 ["lib-coding-104", "coding", "React", "What is wrong with setUser(user) after directly mutating user.name?", "What is wrong with setUser(user) after directly mutating user.name?", ["Same object identity may prevent a rerender", "It changes props automatically", "It executes SQL", "It always clones user"], 0, "Correct answer: Same object identity may prevent a rerender."],
 ["lib-coding-105", "coding", "React", "Given const doubled=useMemo(()=>n*2,[n]); and n=4, what is doubled?", "Given const doubled=useMemo(()=>n*2,[n]); and n=4, what is doubled?", ["undefined", "2", "4", "8"], 3, "Correct answer: 8."],
 ["lib-coding-106", "coding", "Node.js", "Node.js: output challenge 01", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(Buffer.from('ABC').length);", ["6", "1", "undefined", "3"], 3, "Correct answer: 3."],
 ["lib-coding-107", "coding", "Node.js", "Node.js: output challenge 02", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:path').posix.basename('/a/b.txt'));", ["/a/b.txt", "/a", "b", "b.txt"], 3, "Correct answer: b.txt."],
 ["lib-coding-108", "coding", "Node.js", "Node.js: output challenge 03", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:path').posix.extname('report.pdf'));", ["pdf", ".pdf", "report", ".report"], 1, "Correct answer: .pdf."],
 ["lib-coding-109", "coding", "Node.js", "Node.js: output challenge 04", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:path').posix.join('/a','b','c'));", ["/a//b//c", "a/b/c", "/abc", "/a/b/c"], 3, "Correct answer: /a/b/c."],
 ["lib-coding-110", "coding", "Node.js", "Node.js: output challenge 05", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(Buffer.from('hi').toString('hex'));", ["Error", "0101", "6869", "hi"], 2, "Correct answer: 6869."],
 ["lib-coding-111", "coding", "Node.js", "Node.js: output challenge 06", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconst {EventEmitter}=require('node:events');const e=new EventEmitter();e.on('x',n=>console.log(n));e.emit('x',7);", ["7", "undefined", "x", "No output"], 0, "Correct answer: 7."],
 ["lib-coding-112", "coding", "Node.js", "Node.js: output challenge 07", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconst {EventEmitter}=require('node:events');const e=new EventEmitter();let n=0;e.once('x',()=>n++);e.emit('x');e.emit('x');console.log(n);", ["Error", "1", "0", "2"], 1, "Correct answer: 1."],
 ["lib-coding-113", "coding", "Node.js", "Node.js: output challenge 08", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(new URL('https://example.com/a?x=3').searchParams.get('x'));", ["null", "a", "3", "x"], 2, "Correct answer: 3."],
 ["lib-coding-114", "coding", "Node.js", "Node.js: output challenge 09", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(new URL('https://example.com:8080/a').port);", ["example.com", "a", "443", "8080"], 3, "Correct answer: 8080."],
 ["lib-coding-115", "coding", "Node.js", "Node.js: output challenge 10", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(Buffer.alloc(2).toString('hex'));", ["0000", "FFFF", "00", "undefined"], 0, "Correct answer: 0000."],
 ["lib-coding-116", "coding", "Node.js", "Node.js: output challenge 11", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:path').posix.normalize('/a/../b'));", ["/a/../b", "b", "/b", "/a/b"], 2, "Correct answer: /b."],
 ["lib-coding-117", "coding", "Node.js", "Node.js: output challenge 12", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:path').posix.dirname('/a/b.txt'));", ["b.txt", "/a/b.txt", "/a", "/"], 2, "Correct answer: /a."],
 ["lib-coding-118", "coding", "Node.js", "Node.js: output challenge 13", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(Buffer.from([65,66]).toString('utf8'));", ["AB", "65,66", "ab", "Error"], 0, "Correct answer: AB."],
 ["lib-coding-119", "coding", "Node.js", "Node.js: output challenge 14", "Assume Node.js in CommonJS mode.\nWhat is the output?\n\nconsole.log(require('node:querystring').parse('n=7').n);", ["undefined", "Error", "7", "n"], 2, "Correct answer: 7."],
 ["lib-coding-120", "coding", "Node.js", "In Node.js, what prints first: setTimeout(()=>console.log('B'),0); console.log('A'); ?", "In Node.js, what prints first: setTimeout(()=>console.log('B'),0); console.log('A'); ?", ["Both simultaneously", "B", "Nothing", "A"], 3, "Correct answer: A."],
 ["lib-coding-121", "coding", "Express", "Given app.get('/hi',(req,res)=>res.send('Hi')), what response body is sent for GET /hi?", "Given app.get('/hi',(req,res)=>res.send('Hi')), what response body is sent for GET /hi?", ["undefined", "GET", "/hi", "Hi"], 3, "Correct answer: Hi."],
 ["lib-coding-122", "coding", "Express", "Given app.get('/users/:id',(req,res)=>res.send(req.params.id)), what is returned for GET /users/42?", "Given app.get('/users/:id',(req,res)=>res.send(req.params.id)), what is returned for GET /users/42?", ["users", "42", "id", "undefined"], 1, "Correct answer: 42."],
 ["lib-coding-123", "coding", "Express", "Given app.get('/search',(req,res)=>res.send(req.query.q)), what is returned for GET /search?q=java?", "Given app.get('/search',(req,res)=>res.send(req.query.q)), what is returned for GET /search?q=java?", ["undefined", "search", "java", "q"], 2, "Correct answer: java."],
 ["lib-coding-124", "coding", "Express", "For res.status(201).json({ok:true}), what status is sent?", "For res.status(201).json({ok:true}), what status is sent?", ["404", "500", "201", "200"], 2, "Correct answer: 201."],
 ["lib-coding-125", "coding", "Express", "For res.status(404).send('Missing'), what body is sent?", "For res.status(404).send('Missing'), what body is sent?", ["Missing", "404 only", "GET", "undefined"], 0, "Correct answer: Missing."],
 ["lib-coding-126", "coding", "Express", "Given JSON body {\"name\":\"Asha\"} and express.json() registered, what is req.body.name?", "Given JSON body {\"name\":\"Asha\"} and express.json() registered, what is req.body.name?", ["undefined always", "name", "[object Object]", "Asha"], 3, "Correct answer: Asha."],
 ["lib-coding-127", "coding", "Express", "Given app.use((req,res,next)=>{req.tag='ok';next()}), what is req.tag in a subsequent route?", "Given app.use((req,res,next)=>{req.tag='ok';next()}), what is req.tag in a subsequent route?", ["undefined", "Error", "tag", "ok"], 3, "Correct answer: ok."],
 ["lib-coding-128", "coding", "Express", "Given app.use('/api',router) and router.get('/users',handler), what GET path matches?", "Given app.use('/api',router) and router.get('/users',handler), what GET path matches?", ["/users only", "/api only", "/api/users", "/users/api"], 2, "Correct answer: /api/users."],
 ["lib-coding-129", "coding", "Express", "Given res.redirect(302,'/home'), what is the status code?", "Given res.redirect(302,'/home'), what is the status code?", ["200", "201", "404", "302"], 3, "Correct answer: 302."],
 ["lib-coding-130", "coding", "Express", "Given app.post('/items',handler), which request normally matches that route?", "Given app.post('/items',handler), which request normally matches that route?", ["POST /items", "GET /item", "DELETE /items", "GET /items"], 0, "Correct answer: POST /items."],
 ["lib-coding-131", "coding", "Express", "Given res.set('X-Mode','demo').send('OK'), what is the X-Mode header value?", "Given res.set('X-Mode','demo').send('OK'), what is the X-Mode header value?", ["X-Mode", "OK", "undefined", "demo"], 3, "Correct answer: demo."],
 ["lib-coding-132", "coding", "Express", "Given res.sendStatus(204), what is the HTTP status?", "Given res.sendStatus(204), what is the HTTP status?", ["204", "302", "404", "200"], 0, "Correct answer: 204."],
 ["lib-coding-133", "coding", "Express", "Given req.get('Accept') with request header Accept: application/json, what value is returned?", "Given req.get('Accept') with request header Accept: application/json, what value is returned?", ["Accept", "application/json", "JSON object", "undefined"], 1, "Correct answer: application/json."],
 ["lib-coding-134", "coding", "Express", "Given an ordinary middleware that calls next(new Error('x')), what middleware type is sought next?", "Given an ordinary middleware that calls next(new Error('x')), what middleware type is sought next?", ["React hook", "No middleware", "Static file middleware only", "Error-handling middleware"], 3, "Correct answer: Error-handling middleware."],
 ["lib-coding-135", "coding", "Express", "Given res.json([1,2]), what JSON response body is produced?", "Given res.json([1,2]), what JSON response body is produced?", ["1,2", "{1,2}", "undefined", "[1,2]"], 3, "Correct answer: [1,2]."],
 ["lib-coding-136", "coding", "MongoDB", "For documents {n:2},{n:5},{n:8}, how many match {n:{$gt:4}}?", "For documents {n:2},{n:5},{n:8}, how many match {n:{$gt:4}}?", ["3", "2", "0", "1"], 1, "Correct answer: 2."],
 ["lib-coding-137", "coding", "MongoDB", "For documents {n:2},{n:5},{n:8}, how many match {n:{$in:[2,8]}}?", "For documents {n:2},{n:5},{n:8}, how many match {n:{$in:[2,8]}}?", ["0", "3", "2", "1"], 2, "Correct answer: 2."],
 ["lib-coding-138", "coding", "MongoDB", "Given {n:4}, after {$inc:{n:3}}, what is n?", "Given {n:4}, after {$inc:{n:3}}, what is n?", ["3", "4", "7", "12"], 2, "Correct answer: 7."],
 ["lib-coding-139", "coding", "MongoDB", "Given {name:'A'}, after {$set:{name:'B'}}, what is name?", "Given {name:'A'}, after {$set:{name:'B'}}, what is name?", ["B", "AB", "undefined", "A"], 0, "Correct answer: B."],
 ["lib-coding-140", "coding", "MongoDB", "Given {tags:['a']}, after {$push:{tags:'b'}}, what is tags?", "Given {tags:['a']}, after {$push:{tags:'b'}}, what is tags?", ["['b']", "['a']", "['a','b']", "['ab']"], 2, "Correct answer: ['a','b']."],
 ["lib-coding-141", "coding", "MongoDB", "Given {tags:['a','b','a']}, after {$pull:{tags:'a'}}, what remains?", "Given {tags:['a','b','a']}, after {$pull:{tags:'a'}}, what remains?", ["['b']", "['a','a']", "['a','b']", "[]"], 0, "Correct answer: ['b']."],
 ["lib-coding-142", "coding", "MongoDB", "Given {x:1,y:2}, after {$unset:{y:''}}, what is true about y?", "Given {x:1,y:2}, after {$unset:{y:''}}, what is true about y?", ["Value is empty string", "Field is absent", "Value stays 2", "Value is 0"], 1, "Correct answer: Field is absent."],
 ["lib-coding-143", "coding", "MongoDB", "For n values 3,1,2, what order does sort({n:1}) produce?", "For n values 3,1,2, what order does sort({n:1}) produce?", ["3,2,1", "1,2,3", "3,1,2", "2,3,1"], 1, "Correct answer: 1,2,3."],
 ["lib-coding-144", "coding", "MongoDB", "For n values 3,1,2, what order does sort({n:-1}) produce?", "For n values 3,1,2, what order does sort({n:-1}) produce?", ["2,1,3", "3,1,2", "3,2,1", "1,2,3"], 2, "Correct answer: 3,2,1."],
 ["lib-coding-145", "coding", "MongoDB", "For five matching documents, how many can find({}).limit(2) return at most?", "For five matching documents, how many can find({}).limit(2) return at most?", ["2", "3", "5", "0"], 0, "Correct answer: 2."],
 ["lib-coding-146", "coding", "MongoDB", "For {a:1,b:2,_id:9}, what does projection {a:1,_id:0} return?", "For {a:1,b:2,_id:9}, what does projection {a:1,_id:0} return?", ["{a:1,b:2}", "{b:2}", "{a:1}", "{a:1,_id:9}"], 2, "Correct answer: {a:1}."],
 ["lib-coding-147", "coding", "MongoDB", "Given categories A,A,B, how many groups does {$group:{_id:'$category'}} produce?", "Given categories A,A,B, how many groups does {$group:{_id:'$category'}} produce?", ["1", "0", "3", "2"], 3, "Correct answer: 2."],
 ["lib-coding-148", "coding", "MongoDB", "Given n values 2 and 5, what total does {$group:{_id:null,total:{$sum:'$n'}}} compute?", "Given n values 2 and 5, what total does {$group:{_id:null,total:{$sum:'$n'}}} compute?", ["2", "5", "10", "7"], 3, "Correct answer: 7."],
 ["lib-coding-149", "coding", "MongoDB", "For {a:1} and {b:2}, how many match {a:{$exists:true}}?", "For {a:1} and {b:2}, how many match {a:{$exists:true}}?", ["1", "2", "0", "3"], 0, "Correct answer: 1."],
 ["lib-coding-150", "coding", "MongoDB", "For an array [1,2], what is the array length matched by {$size:2}?", "For an array [1,2], what is the array length matched by {$size:2}?", ["0", "1", "3", "2"], 3, "Correct answer: 2."],
 ["lib-coding-151", "coding", "SQL", "What is SELECT 3 + 4 AS total; expected to return?", "What is SELECT 3 + 4 AS total; expected to return?", ["34", "3", "12", "7"], 3, "Correct answer: 7."],
 ["lib-coding-152", "coding", "SQL", "For table T with n values 2,4,6, what does SELECT SUM(n) FROM T return?", "For table T with n values 2,4,6, what does SELECT SUM(n) FROM T return?", ["6", "12", "3", "4"], 1, "Correct answer: 12."],
 ["lib-coding-153", "coding", "SQL", "For table T with n values 2,4,6, what does SELECT AVG(n) FROM T return?", "For table T with n values 2,4,6, what does SELECT AVG(n) FROM T return?", ["3", "12", "4", "6"], 2, "Correct answer: 4."],
 ["lib-coding-154", "coding", "SQL", "For table T with n values 2,4,6, what does SELECT MAX(n) FROM T return?", "For table T with n values 2,4,6, what does SELECT MAX(n) FROM T return?", ["4", "2", "6", "12"], 2, "Correct answer: 6."],
 ["lib-coding-155", "coding", "SQL", "For table T with n values 2,4,6, what does SELECT MIN(n) FROM T return?", "For table T with n values 2,4,6, what does SELECT MIN(n) FROM T return?", ["0", "6", "4", "2"], 3, "Correct answer: 2."],
 ["lib-coding-156", "coding", "SQL", "For n values 2,NULL,5, what does SELECT COUNT(n) FROM T return?", "For n values 2,NULL,5, what does SELECT COUNT(n) FROM T return?", ["2", "3", "1", "0"], 0, "Correct answer: 2."],
 ["lib-coding-157", "coding", "SQL", "For n values 2,NULL,5, what does SELECT COUNT(*) FROM T return?", "For n values 2,NULL,5, what does SELECT COUNT(*) FROM T return?", ["3", "2", "1", "0"], 0, "Correct answer: 3."],
 ["lib-coding-158", "coding", "SQL", "For n values 1,1,2, how many rows does SELECT DISTINCT n FROM T return?", "For n values 1,1,2, how many rows does SELECT DISTINCT n FROM T return?", ["3", "1", "2", "0"], 2, "Correct answer: 2."],
 ["lib-coding-159", "coding", "SQL", "For n values 1,2,3, how many rows match WHERE n BETWEEN 1 AND 2?", "For n values 1,2,3, how many rows match WHERE n BETWEEN 1 AND 2?", ["2", "0", "1", "3"], 0, "Correct answer: 2."],
 ["lib-coding-160", "coding", "SQL", "For n values 1,2,3, how many rows match WHERE n IN (1,3)?", "For n values 1,2,3, how many rows match WHERE n IN (1,3)?", ["1", "3", "0", "2"], 3, "Correct answer: 2."],
 ["lib-coding-161", "coding", "SQL", "For n values 5,2,8, what is the first value with ORDER BY n ASC?", "For n values 5,2,8, what is the first value with ORDER BY n ASC?", ["5", "8", "2", "0"], 2, "Correct answer: 2."],
 ["lib-coding-162", "coding", "SQL", "For n values 5,2,8, what is the first value with ORDER BY n DESC?", "For n values 5,2,8, what is the first value with ORDER BY n DESC?", ["0", "2", "8", "5"], 2, "Correct answer: 8."],
 ["lib-coding-163", "coding", "SQL", "For table T with n values 1,2,3, how many rows match WHERE n>1 AND n<3?", "For table T with n values 1,2,3, how many rows match WHERE n>1 AND n<3?", ["1", "3", "2", "0"], 0, "Correct answer: 1."],
 ["lib-coding-164", "coding", "SQL", "Given left IDs 1,2 and right IDs 2,3 (unique), how many rows does INNER JOIN on equal ID produce?", "Given left IDs 1,2 and right IDs 2,3 (unique), how many rows does INNER JOIN on equal ID produce?", ["2", "1", "3", "4"], 1, "Correct answer: 1."],
 ["lib-coding-165", "coding", "SQL", "Given left IDs 1,2 and right IDs 2,3 (unique), how many rows does LEFT JOIN on equal ID produce?", "Given left IDs 1,2 and right IDs 2,3 (unique), how many rows does LEFT JOIN on equal ID produce?", ["1", "4", "2", "3"], 2, "Correct answer: 2."],
 ["lib-coding-166", "coding", "DBMS", "A table has rows with primary key IDs 1 and 2. What happens if you insert another ID 2?", "A table has rows with primary key IDs 1 and 2. What happens if you insert another ID 2?", ["Duplicate primary key is allowed", "Existing row is always overwritten", "Primary key violation", "A new ID is automatically assigned"], 2, "Correct answer: Primary key violation."],
 ["lib-coding-167", "coding", "DBMS", "A nullable foreign key references Parent(id). Parent contains ID 5 only. Which non-null child ID is valid?", "A nullable foreign key references Parent(id). Parent contains ID 5 only. Which non-null child ID is valid?", ["5", "0", "6", "Any integer"], 0, "Correct answer: 5."],
 ["lib-coding-168", "coding", "DBMS", "A column is NOT NULL and has no default. An insert explicitly sets it to NULL. What happens?", "A column is NOT NULL and has no default. An insert explicitly sets it to NULL. What happens?", ["Constraint violation", "Silently drops the column", "Stores an empty string always", "Stores zero always"], 0, "Correct answer: Constraint violation."],
 ["lib-coding-169", "coding", "DBMS", "A UNIQUE NOT NULL column holds A and B. Inserting another A does what?", "A UNIQUE NOT NULL column holds A and B. Inserting another A does what?", ["Removes B", "Updates A automatically", "Creates a duplicate", "Violates uniqueness"], 3, "Correct answer: Violates uniqueness."],
 ["lib-coding-170", "coding", "DBMS", "A transaction debits 100 and credits 100. It rolls back before commit. What is the net committed change?", "A transaction debits 100 and credits 100. It rolls back before commit. What is the net committed change?", ["200", "100", "-100", "0"], 3, "Correct answer: 0."],
 ["lib-coding-171", "coding", "DBMS", "After BEGIN, UPDATE balance from 50 to 70, then ROLLBACK (no other updates), what is the stored balance?", "After BEGIN, UPDATE balance from 50 to 70, then ROLLBACK (no other updates), what is the stored balance?", ["70", "0", "20", "50"], 3, "Correct answer: 50."],
 ["lib-coding-172", "coding", "DBMS", "After BEGIN, UPDATE balance from 50 to 70, then COMMIT, what is the stored balance?", "After BEGIN, UPDATE balance from 50 to 70, then COMMIT, what is the stored balance?", ["20", "0", "70", "50"], 2, "Correct answer: 70."],
 ["lib-coding-173", "coding", "DBMS", "A table has studentId and courseId as a composite primary key. Existing (1,2). Which insert is valid?", "A table has studentId and courseId as a composite primary key. Existing (1,2). Which insert is valid?", ["(1,3)", "(1,2)", "(1,NULL)", "(NULL,2)"], 0, "Correct answer: (1,3)."],
 ["lib-coding-174", "coding", "DBMS", "If A determines B and B determines C, which dependency follows by transitivity?", "If A determines B and B determines C, which dependency follows by transitivity?", ["C determines A", "B determines A", "A determines C", "C determines B"], 2, "Correct answer: A determines C."],
 ["lib-coding-175", "coding", "DBMS", "In Student(id,name), id uniquely identifies each row. Which attribute is a candidate key?", "In Student(id,name), id uniquely identifies each row. Which attribute is a candidate key?", ["id and name as a minimal key", "id", "No key", "name always"], 1, "Correct answer: id."],
 ["lib-coding-176", "coding", "DBMS", "An order has many line items. Which side normally holds order_id as a foreign key?", "An order has many line items. Which side normally holds order_id as a foreign key?", ["Both must use the same primary key", "Orders only", "Line items", "Neither"], 2, "Correct answer: Line items."],
 ["lib-coding-177", "coding", "DBMS", "Table A has 3 rows and B has 4 rows. How many rows are in their Cartesian product?", "Table A has 3 rows and B has 4 rows. How many rows are in their Cartesian product?", ["3", "7", "4", "12"], 3, "Correct answer: 12."],
 ["lib-coding-178", "coding", "DBMS", "A relation stores a list of multiple phone numbers in one cell. Which normal form is not satisfied in the conven…", "A relation stores a list of multiple phone numbers in one cell. Which normal form is not satisfied in the conventional model?", ["All normal forms satisfied", "1NF", "Only BCNF", "Only 3NF"], 1, "Correct answer: 1NF."],
 ["lib-coding-179", "coding", "DBMS", "Two transactions each hold a lock that the other needs. What situation is this?", "Two transactions each hold a lock that the other needs. What situation is this?", ["Commit", "Normalization", "Deadlock", "Index scan"], 2, "Correct answer: Deadlock."],
 ["lib-coding-180", "coding", "DBMS", "An index on rollNumber can help which query most directly?", "An index on rollNumber can help which query most directly?", ["SELECT every row necessarily", "ORDER BY unrelated text always", "WHERE rollNumber = 42", "UPDATE every row always"], 2, "Correct answer: WHERE rollNumber = 42."],
 ["lib-coding-181", "coding", "PHP", "PHP: output challenge 01", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho 3 + 4;", ["34", "Error", "12", "7"], 3, "Correct answer: 7."],
 ["lib-coding-182", "coding", "PHP", "PHP: output challenge 02", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho 'ab' . 'cd';", ["ab cd", "Error", "abcd", "ab+cd"], 2, "Correct answer: abcd."],
 ["lib-coding-183", "coding", "PHP", "PHP: output challenge 03", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho strlen('hello');", ["6", "5", "0", "4"], 1, "Correct answer: 5."],
 ["lib-coding-184", "coding", "PHP", "PHP: output challenge 04", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\n$a=[2,4,6]; echo $a[1];", ["4", "Error", "6", "2"], 0, "Correct answer: 4."],
 ["lib-coding-185", "coding", "PHP", "PHP: output challenge 05", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\n$a=['x'=>8]; echo $a['x'];", ["x", "Error", "0", "8"], 3, "Correct answer: 8."],
 ["lib-coding-186", "coding", "PHP", "PHP: output challenge 06", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho count([1,2,3]);", ["1", "0", "2", "3"], 3, "Correct answer: 3."],
 ["lib-coding-187", "coding", "PHP", "PHP: output challenge 07", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho strtoupper('abc');", ["abc", "ABC", "Abc", "Error"], 1, "Correct answer: ABC."],
 ["lib-coding-188", "coding", "PHP", "PHP: output challenge 08", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho substr('hello',1,3);", ["ello", "hel", "ell", "llo"], 2, "Correct answer: ell."],
 ["lib-coding-189", "coding", "PHP", "PHP: output challenge 09", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho 11 % 4;", ["1", "2", "3", "4"], 2, "Correct answer: 3."],
 ["lib-coding-190", "coding", "PHP", "PHP: output challenge 10", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho (7>4 ? 'yes' : 'no');", ["true", "no", "7", "yes"], 3, "Correct answer: yes."],
 ["lib-coding-191", "coding", "PHP", "PHP: output challenge 11", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\n$a=[1,2]; $a[]=3; echo count($a);", ["1", "3", "Error", "2"], 1, "Correct answer: 3."],
 ["lib-coding-192", "coding", "PHP", "PHP: output challenge 12", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho implode('-', ['a','b']);", ["Array", "a-b", "a,b", "ab"], 1, "Correct answer: a-b."],
 ["lib-coding-193", "coding", "PHP", "PHP: output challenge 13", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho array_sum([2,3,5]);", ["6", "30", "10", "3"], 2, "Correct answer: 10."],
 ["lib-coding-194", "coding", "PHP", "PHP: output challenge 14", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho intdiv(9,2);", ["4.5", "5", "Error", "4"], 3, "Correct answer: 4."],
 ["lib-coding-195", "coding", "PHP", "PHP: output challenge 15", "Assume PHP 8 inside PHP tags.\nWhat is the output?\n\necho json_encode(['a'=>1]);", ["{\"a\":\"1\"}", "{\"a\":1}", "a=1", "[1]"], 1, "Correct answer: {\"a\":1}."],
 ["lib-coding-196", "coding", "MySQLi", "Given $stmt=$db->prepare('SELECT * FROM users WHERE id=?'); which bind_param type fits integer $id?", "Given $stmt=$db->prepare('SELECT * FROM users WHERE id=?'); which bind_param type fits integer $id?", ["s", "i", "b", "d"], 1, "Correct answer: i."],
 ["lib-coding-197", "coding", "MySQLi", "Given $stmt=$db->prepare('SELECT * FROM users WHERE email=?'); which type fits string $email?", "Given $stmt=$db->prepare('SELECT * FROM users WHERE email=?'); which type fits string $email?", ["d", "i", "b", "s"], 3, "Correct answer: s."],
 ["lib-coding-198", "coding", "MySQLi", "Given two placeholders WHERE id=? AND email=?, which type string binds integer then string?", "Given two placeholders WHERE id=? AND email=?, which type string binds integer then string?", ["is", "s", "si", "ii"], 0, "Correct answer: is."],
 ["lib-coding-199", "coding", "MySQLi", "Given UPDATE users SET score=? WHERE id=? with two integers, which bind type string is correct?", "Given UPDATE users SET score=? WHERE id=? with two integers, which bind type string is correct?", ["ss", "ii", "i", "is"], 1, "Correct answer: ii."],
 ["lib-coding-200", "coding", "MySQLi", "Given INSERT INTO t(price) VALUES (?) and a double $price, which bind type character fits?", "Given INSERT INTO t(price) VALUES (?) and a double $price, which bind type character fits?", ["d", "i", "b", "s only"], 0, "Correct answer: d."],
 ["lib-coding-201", "coding", "MySQLi", "After a SELECT returns {id:3,name:'Asha'}, $row=$result->fetch_assoc(); what is $row['name']?", "After a SELECT returns {id:3,name:'Asha'}, $row=$result->fetch_assoc(); what is $row['name']?", ["Asha", "name", "3", "null"], 0, "Correct answer: Asha."],
 ["lib-coding-202", "coding", "MySQLi", "A buffered SELECT result contains 5 rows. What is $result->num_rows?", "A buffered SELECT result contains 5 rows. What is $result->num_rows?", ["1", "Undefined always", "0", "5"], 3, "Correct answer: 5."],
 ["lib-coding-203", "coding", "MySQLi", "An UPDATE changes exactly 3 rows; default affected-rows behavior. What is $db->affected_rows?", "An UPDATE changes exactly 3 rows; default affected-rows behavior. What is $db->affected_rows?", ["Number of columns", "0", "1", "3"], 3, "Correct answer: 3."],
 ["lib-coding-204", "coding", "MySQLi", "An INSERT generates AUTO_INCREMENT id 18. What is $db->insert_id?", "An INSERT generates AUTO_INCREMENT id 18. What is $db->insert_id?", ["18", "1", "0", "Number of columns"], 0, "Correct answer: 18."],
 ["lib-coding-205", "coding", "MySQLi", "Which statement makes a prepared query run after binding its values?", "Which statement makes a prepared query run after binding its values?", ["$stmt->execute();", "$stmt->fetch_assoc();", "$stmt->prepare();", "$stmt->close();"], 0, "Correct answer: $stmt->execute();."],
 ["lib-coding-206", "coding", "MySQLi", "Which call sets the client character set to full UTF-8 for MySQL?", "Which call sets the client character set to full UTF-8 for MySQL?", ["$db->set_charset('latin1');", "$db->encoding('UTF-8');", "$db->set_charset('utf8mb4');", "$db->charset('ascii');"], 2, "Correct answer: $db->set_charset('utf8mb4');."],
 ["lib-coding-207", "coding", "MySQLi", "A transaction on InnoDB changes a row, then calls $db->rollback() before commit. What happens?", "A transaction on InnoDB changes a row, then calls $db->rollback() before commit. What happens?", ["Database is deleted", "Change is committed", "Connection must always close", "Uncommitted change is undone"], 3, "Correct answer: Uncommitted change is undone."],
 ["lib-coding-208", "coding", "MySQLi", "Which statement correctly binds two variables to two placeholders using MySQLi?", "Which statement correctly binds two variables to two placeholders using MySQLi?", ["$stmt->bind_param('si',$name,$id);", "$stmt->bind_param('si');", "$stmt->bind_param('s',$name,$id);", "$stmt->bind_param($name,$id);"], 0, "Correct answer: $stmt->bind_param('si',$name,$id);."],
 ["lib-coding-209", "coding", "MySQLi", "Given $row=$result->fetch_row() returns [7,'Ana'], what is $row[1]?", "Given $row=$result->fetch_row() returns [7,'Ana'], what is $row[1]?", ["1", "Ana", "7", "null"], 1, "Correct answer: Ana."],
 ["lib-coding-210", "coding", "MySQLi", "For SELECT COUNT(*) AS total FROM t returning total=6, $row=$result->fetch_assoc(); which expression retrieves t…", "For SELECT COUNT(*) AS total FROM t returning total=6, $row=$result->fetch_assoc(); which expression retrieves that value?", ["$row['total']", "$row['COUNT']", "$db->insert_id", "$result->num_rows"], 0, "Correct answer: $row['total']."],
 ["lib-coding-211", "coding", "HTML & CSS", "What text is visible inside <a href=\"/home\">Home</a>?", "What text is visible inside <a href=\"/home\">Home</a>?", ["/home", "a", "Home", "href"], 2, "Correct answer: Home."],
 ["lib-coding-212", "coding", "HTML & CSS", "What does <input type=\"checkbox\" checked> show initially?", "What does <input type=\"checkbox\" checked> show initially?", ["Unchecked checkbox", "Checked checkbox", "Text input", "Radio button"], 1, "Correct answer: Checked checkbox."],
 ["lib-coding-213", "coding", "HTML & CSS", "What does <ol><li>A</li><li>B</li></ol> represent?", "What does <ol><li>A</li><li>B</li></ol> represent?", ["An unordered list", "A single paragraph", "A two-column table", "An ordered list of two items"], 3, "Correct answer: An ordered list of two items."],
 ["lib-coding-214", "coding", "HTML & CSS", "Which element gets red text for .note {color:red} and <p class=\"note\">Hi</p>?", "Which element gets red text for .note {color:red} and <p class=\"note\">Hi</p>?", ["Only the body", "All images", "The p element", "No element"], 2, "Correct answer: The p element."],
 ["lib-coding-215", "coding", "HTML & CSS", "For #box {width:100px;padding:10px;border:0;box-sizing:content-box}, what is total horizontal box width?", "For #box {width:100px;padding:10px;border:0;box-sizing:content-box}, what is total horizontal box width?", ["100px", "80px", "110px", "120px"], 3, "Correct answer: 120px."],
 ["lib-coding-216", "coding", "HTML & CSS", "For #box {width:100px;padding:10px;border:0;box-sizing:border-box}, what is total horizontal box width?", "For #box {width:100px;padding:10px;border:0;box-sizing:border-box}, what is total horizontal box width?", ["80px", "110px", "100px", "120px"], 2, "Correct answer: 100px."],
 ["lib-coding-217", "coding", "HTML & CSS", "Given <div style=\"display:none\">Hi</div>, what happens to the element's layout space?", "Given <div style=\"display:none\">Hi</div>, what happens to the element's layout space?", ["It occupies no layout space", "It turns bold", "It becomes fixed", "It keeps normal space"], 0, "Correct answer: It occupies no layout space."],
 ["lib-coding-218", "coding", "HTML & CSS", "Given visibility:hidden on a normal block, what happens?", "Given visibility:hidden on a normal block, what happens?", ["It becomes visible", "It always becomes display:none", "It is deleted from DOM", "It is hidden but retains layout space"], 3, "Correct answer: It is hidden but retains layout space."],
 ["lib-coding-219", "coding", "HTML & CSS", "For font-size:20px on html, what is 2rem?", "For font-size:20px on html, what is 2rem?", ["20px", "2px", "10px", "40px"], 3, "Correct answer: 40px."],
 ["lib-coding-220", "coding", "HTML & CSS", "For a 200px parent content width, a normal child width:50% with no padding/border is how wide?", "For a 200px parent content width, a normal child width:50% with no padding/border is how wide?", ["200px", "150px", "100px", "50px"], 2, "Correct answer: 100px."],
 ["lib-coding-221", "coding", "HTML & CSS", "For display:flex; flex-direction:column, what is the default main-axis direction in a horizontal writing mode?", "For display:flex; flex-direction:column, what is the default main-axis direction in a horizontal writing mode?", ["Horizontal", "Diagonal", "None", "Vertical"], 3, "Correct answer: Vertical."],
 ["lib-coding-222", "coding", "HTML & CSS", "For grid-template-columns:repeat(3,1fr), how many explicit column tracks are defined?", "For grid-template-columns:repeat(3,1fr), how many explicit column tracks are defined?", ["1", "2", "3", "0"], 2, "Correct answer: 3."],
 ["lib-coding-223", "coding", "HTML & CSS", "For <label for=\"email\">Email</label><input id=\"email\">, clicking the label normally does what?", "For <label for=\"email\">Email</label><input id=\"email\">, clicking the label normally does what?", ["Submits the form", "Changes its type", "Focuses the input", "Deletes the input"], 2, "Correct answer: Focuses the input."],
 ["lib-coding-224", "coding", "HTML & CSS", "For p {color:blue} and <p style=\"color:red\">Hi</p>, with no important rules, which color wins?", "For p {color:blue} and <p style=\"color:red\">Hi</p>, with no important rules, which color wins?", ["blue", "red", "transparent", "black always"], 1, "Correct answer: red."],
 ["lib-coding-225", "coding", "HTML & CSS", "For <button type=\"button\">Save</button> inside a form, what is its default submit behavior?", "For <button type=\"button\">Save</button> inside a form, what is its default submit behavior?", ["Navigates to /save", "Does not submit the form", "Always submits form", "Resets form"], 1, "Correct answer: Does not submit the form."],
 ["lib-coding-226", "coding", "Data structures & algorithms", "Start with empty stack; push 2, push 5, pop. Which value is removed?", "Start with empty stack; push 2, push 5, pop. Which value is removed?", ["2", "0", "7", "5"], 3, "Correct answer: 5."],
 ["lib-coding-227", "coding", "Data structures & algorithms", "Start with empty queue; enqueue 4, enqueue 9, dequeue. Which value is removed?", "Start with empty queue; enqueue 4, enqueue 9, dequeue. Which value is removed?", ["4", "9", "0", "13"], 0, "Correct answer: 4."],
 ["lib-coding-228", "coding", "Data structures & algorithms", "For sorted array [2,4,6,8,10], binary search target 6 with initial midpoint index 2 (zero based). What happens f…", "For sorted array [2,4,6,8,10], binary search target 6 with initial midpoint index 2 (zero based). What happens first?", ["Search right half", "Search left half", "Target found", "Target absent"], 2, "Correct answer: Target found."],
 ["lib-coding-229", "coding", "Data structures & algorithms", "Linear search [4,7,2,9] for 2 from the beginning. How many comparisons?", "Linear search [4,7,2,9] for 2 from the beginning. How many comparisons?", ["4", "1", "2", "3"], 3, "Correct answer: 3."],
 ["lib-coding-230", "coding", "Data structures & algorithms", "For ascending bubble sort, first pass through [3,1,2] comparing adjacent pairs left to right, what is array?", "For ascending bubble sort, first pass through [3,1,2] comparing adjacent pairs left to right, what is array?", ["[2,1,3]", "[1,3,2]", "[1,2,3]", "[3,2,1]"], 2, "Correct answer: [1,2,3]."],
 ["lib-coding-231", "coding", "Data structures & algorithms", "For ascending selection sort, select smallest in [8,2,5] and swap into first index. What is array?", "For ascending selection sort, select smallest in [8,2,5] and swap into first index. What is array?", ["[2,8,5]", "[8,5,2]", "[2,5,8]", "[5,2,8]"], 0, "Correct answer: [2,8,5]."],
 ["lib-coding-232", "coding", "Data structures & algorithms", "For insertion sort, insert 3 into sorted prefix [1,5]. What is new prefix?", "For insertion sort, insert 3 into sorted prefix [1,5]. What is new prefix?", ["[1,5,3]", "[1,3,5]", "[3,1,5]", "[5,3,1]"], 1, "Correct answer: [1,3,5]."],
 ["lib-coding-233", "coding", "Data structures & algorithms", "Merge sorted arrays [1,4] and [2,3]. What is result?", "Merge sorted arrays [1,4] and [2,3]. What is result?", ["[1,2,3,4]", "[4,3,2,1]", "[1,4,2,3]", "[2,3,1,4]"], 0, "Correct answer: [1,2,3,4]."],
 ["lib-coding-234", "coding", "Data structures & algorithms", "A binary tree has root A, left B, right C. What is preorder traversal?", "A binary tree has root A, left B, right C. What is preorder traversal?", ["B C A", "B A C", "C B A", "A B C"], 3, "Correct answer: A B C."],
 ["lib-coding-235", "coding", "Data structures & algorithms", "A binary tree has root A, left B, right C. What is postorder traversal?", "A binary tree has root A, left B, right C. What is postorder traversal?", ["B C A", "B A C", "C A B", "A B C"], 0, "Correct answer: B C A."],
 ["lib-coding-236", "coding", "Data structures & algorithms", "A binary tree has root A, left B, right C. What is inorder traversal?", "A binary tree has root A, left B, right C. What is inorder traversal?", ["B C A", "B A C", "A B C", "C A B"], 1, "Correct answer: B A C."],
 ["lib-coding-237", "coding", "Data structures & algorithms", "Hash function h(k)=k mod 5. Which bucket receives key 12?", "Hash function h(k)=k mod 5. Which bucket receives key 12?", ["0", "12", "5", "2"], 3, "Correct answer: 2."],
 ["lib-coding-238", "coding", "Data structures & algorithms", "A min-heap contains values 9,3,6. Which value is extracted first?", "A min-heap contains values 9,3,6. Which value is extracted first?", ["18", "3", "9", "6"], 1, "Correct answer: 3."],
 ["lib-coding-239", "coding", "Data structures & algorithms", "An undirected graph has edges A-B and B-C. What is the shortest unweighted path length from A to C?", "An undirected graph has edges A-B and B-C. What is the shortest unweighted path length from A to C?", ["0", "1", "3", "2"], 3, "Correct answer: 2."],
 ["lib-coding-240", "coding", "Data structures & algorithms", "How many iterations does for i=1 to 4 inclusive with an inner loop j=1 to 3 inclusive perform in total?", "How many iterations does for i=1 to 4 inclusive with an inner loop j=1 to 3 inclusive perform in total?", ["12", "3", "4", "7"], 0, "Correct answer: 12."],
 ["lib-coding-241", "coding", "MERN", "A React client fetches /api/items, an Express route queries MongoDB and returns res.json([{name:\"Book\"}]). What…", "A React client fetches /api/items, an Express route queries MongoDB and returns res.json([{name:\"Book\"}]). What value is data[0].name after await response.json()?", ["undefined", "MongoDB", "Book", "items"], 2, "Correct answer: Book."],
 ["lib-coding-242", "coding", "MERN", "An authenticated React app sends POST /api/tasks with JSON {\"title\":\"Study\"}. Which backend sequence correctly s…", "An authenticated React app sends POST /api/tasks with JSON {\"title\":\"Study\"}. Which backend sequence correctly saves a new task?", ["Validate authorization and body, insert in MongoDB, return 201", "Run a GET request to delete all tasks", "Store database credentials in React, then insert directly", "Return 201 without checking or saving"], 0, "Correct answer: Validate authorization and body, insert in MongoDB, return 201."]
].map(([id,kind,topic,title,prompt,options,correct,explanation])=>({id,kind,topic,title,prompt,options,correct,explanation,mode:'objective',ownerUid:'',published:true,builtin:true,points:kind==='coding'?20:10}));
const learningKind = v => {need(['practice','coding'].includes(v),'Invalid learning arena.');return v;};
const learningDay = stamp => new Date(stamp+19800000).toISOString().slice(0,10); // IST calendar day
const learningDayNumber = day => Math.floor(Date.parse(day+'T00:00:00Z')/86400000);
const learningAttemptKey=(uid,challengeId)=>hash(JSON.stringify([uid,challengeId]));
async function learningGuard(u){
 role(u,'student');
 const snap=await c('exam_attempts').where('studentUid','==',u.uid).where('status','==','active').get();
 need(!snap.docs.some(s=>s.data().deadline>now()),'Learning Arena and Skill Passport are unavailable during an active examination.','failed-precondition');
}
function learningVisible(u,q){return q.builtin===true||(q.published===true&&q.collegeId===u.collegeId&&q.departmentId===u.departmentId&&q.semesterId===u.semesterId);}
function learningPublic(q){const {correct,explanation,ownerUid,collegeId,...pub}=q;return pub;}
function learningReceipt(a){return {challengeId:a.challengeId,kind:a.kind,mode:a.mode,title:a.title,status:a.status,attempts:a.attempts,points:a.points||0,completedAt:a.completedAt||0,updatedAt:a.updatedAt||0,feedback:a.feedback||'',...(a.mode==='code'?{code:a.code||''}:{})};}
async function learningList(u,d){
 const kind=learningKind(d.kind);role(u,'faculty','student');
 if(u.role==='faculty'){
  const mine=rows(await c('learning_challenges').where('ownerUid','==',u.uid).get()).filter(q=>q.kind===kind&&q.collegeId===u.collegeId&&facultyScope(u,q.departmentId));
  return {challenges:mine.sort((a,b)=>b.createdAt-a.createdAt),attempts:[],dailyId:''};
 }
 await learningGuard(u);
 const custom=rows(await c('learning_challenges').where('collegeId','==',u.collegeId).get()).filter(q=>q.kind===kind&&learningVisible(u,q));
 const base=learningBuiltins.filter(q=>q.kind===kind);
 const challenges=[...base,...custom].map(learningPublic);
 const keys=new Set(challenges.map(q=>q.id));
 const attempts=rows(await c('learning_attempts').where('studentUid','==',u.uid).get()).filter(a=>a.kind===kind&&keys.has(a.challengeId)).map(learningReceipt);
 return {challenges,attempts,dailyId:base.length?base[learningDayNumber(learningDay(now()))%base.length].id:''};
}
async function learningCreate(u,d){
 role(u,'faculty');const kind=learningKind(d.kind),departmentId=id(d.departmentId),semesterId=id(d.semesterId);
 need(facultyScope(u,departmentId),'Department not assigned.','permission-denied');
 const [dept,sem]=await Promise.all([get('departments',departmentId),get('semesters',semesterId)]);
 need(dept.active===true&&dept.collegeId===u.collegeId&&sem.active===true&&sem.departmentId===departmentId,'Invalid department or semester.');
 const fields=learningContent(kind,d);
 const ref=c('learning_challenges').doc();await ref.set({kind,...fields,ownerUid:u.uid,collegeId:u.collegeId,departmentId,semesterId,published:d.published===true,points:kind==='coding'?20:10,createdAt:now()});
 await audit(u,'createLearningChallenge',ref.id);return {id:ref.id};
}
function learningContent(kind,d){
 need(['objective','code'].includes(d.mode),'Invalid challenge type.');const mode=d.mode;need(kind==='coding'||mode==='objective','Practice questions must be objective.');
 const title=str(d.title,120),topic=str(d.topic,80),prompt=str(d.prompt,6000);
 let body={};
 if(mode==='objective'){
  need(Array.isArray(d.options)&&d.options.length===4,'Enter four options.');const options=d.options.map(v=>str(v,500));need(new Set(options).size===4,'Options must be distinct.');
  need(Number.isInteger(d.correct),'Select the correct option.');body={options,correct:integer(d.correct,0,3),explanation:opt(d.explanation,1500)};
 }else body={starter:opt(d.starter,6000),rubric:str(d.rubric,2000)};
 return {mode,title,topic,prompt,...body};
}
// All rows are checked before a single atomic transaction. A content fingerprint
// makes network retries safe without changing previously awarded challenge IDs.
async function learningBulkImport(u,d){
 role(u,'faculty');const kind=learningKind(d.kind),departmentId=id(d.departmentId),semesterId=id(d.semesterId);
 need(facultyScope(u,departmentId),'Department not assigned.','permission-denied');
 need(typeof d.published==='boolean','Choose publish or draft.');
 need(Array.isArray(d.items)&&d.items.length>=1&&d.items.length<=250,'Import 1–250 questions per file.');
 need(Buffer.byteLength(JSON.stringify(d.items),'utf8')<=3000000,'Import content is too large. Split the workbook.');
 const seen=new Set();const fields=d.items.map((item,i)=>{
  const row=Number.isInteger(item?.row)&&item.row>=2&&item.row<=1048576?item.row:i+2;
  try{
   need(item&&typeof item==='object'&&!Array.isArray(item),'Invalid row.');
   const value=learningContent(kind,item),key=JSON.stringify(value);
   need(!seen.has(key),'Duplicate question in this file.');seen.add(key);return value;
  }catch(e){if(e instanceof HttpsError)fail('Excel row '+row+': '+e.message,e.code);throw e;}
 });
 // Scope + normalized row content identifies an import, independent of row numbers or publish toggle.
 const fingerprint=hash(JSON.stringify([u.uid,u.collegeId,kind,departmentId,semesterId,fields.map(x=>JSON.stringify(x)).sort()]));
 const log=c('activity_logs').doc('learning_import_'+fingerprint);
 return db.runTransaction(async t=>{
  const [actor,college,dept,sem,receipt]=await Promise.all([
   t.get(c('users').doc(u.uid)),t.get(c('colleges').doc(u.collegeId)),t.get(c('departments').doc(departmentId)),t.get(c('semesters').doc(semesterId)),t.get(log)
  ]);
  const p=actor.data();need(actor.exists&&p.active===true&&!p.deletionPending&&!p.mustChangePassword&&p.collegeId===u.collegeId&&facultyScope(p,departmentId),'Department not assigned or account inactive.','permission-denied');
  need(college.exists&&college.data().active===true&&dept.exists&&dept.data().active===true&&dept.data().collegeId===u.collegeId&&sem.exists&&sem.data().active===true&&sem.data().departmentId===departmentId,'Invalid department or semester.');
  if(receipt.exists)return {count:receipt.data().count,alreadyImported:true,published:receipt.data().published};
  const stamp=now();for(const value of fields)t.create(c('learning_challenges').doc(),{kind,...value,ownerUid:u.uid,collegeId:u.collegeId,departmentId,semesterId,published:d.published,points:kind==='coding'?20:10,createdAt:stamp});
  t.create(log,{actorUid:u.uid,actorName:p.name||u.uid,action:'bulkImportLearningChallenges',target:kind,departmentId,semesterId,count:fields.length,published:d.published,createdAt:stamp});
  return {count:fields.length,alreadyImported:false,published:d.published};
 });
}
async function learningVisibility(u,d){
 role(u,'faculty');const q=await owned('learning_challenges',d.id,u);need(q.collegeId===u.collegeId&&facultyScope(u,q.departmentId),'Department not assigned.','permission-denied');
 if(d.published===true){const sem=await get('semesters',q.semesterId);need(sem.active===true&&sem.departmentId===q.departmentId,'Semester is inactive.');}
 await c('learning_challenges').doc(q.id).update({published:d.published===true,updatedAt:now()});await audit(u,'learningVisibility',q.id);return {ok:true};
}
async function learningSubmit(u,d){
 await learningGuard(u);const challengeId=id(d.challengeId),builtin=learningBuiltins.find(q=>q.id===challengeId);
 const ref=c('learning_attempts').doc(learningAttemptKey(u.uid,challengeId));
 return db.runTransaction(async t=>{
  const [profile,old,custom,active]=await Promise.all([t.get(c('users').doc(u.uid)),t.get(ref),...(builtin?[Promise.resolve(null)]:[t.get(c('learning_challenges').doc(challengeId))]),t.get(c('exam_attempts').where('studentUid','==',u.uid).where('status','==','active'))]);
  const p=profile.data();need(profile.exists&&p.active===true&&p.role==='student'&&!p.mustChangePassword&&!p.deletionPending,'Account is inactive.','permission-denied');
  need(!active.docs.some(x=>x.data().deadline>now()),'Learning Arena is unavailable during an active examination.','failed-precondition');
  const q=builtin||(custom?.exists?{...custom.data(),id:custom.id}:null);
  need(q&&learningVisible(p,q),'Challenge unavailable for your batch.','permission-denied');
  const a=old.data()||{};if(a.status==='completed'||a.status==='submitted')return learningReceipt(a);
  need((a.attempts||0)<20,'Attempt limit reached.','failed-precondition');
  const stamp=Math.max(now(),(a.updatedAt||0)+1),base={challengeId,kind:q.kind,mode:q.mode,title:q.title,ownerUid:q.ownerUid||'',studentUid:u.uid,collegeId:p.collegeId,departmentId:p.departmentId,semesterId:p.semesterId,attempts:(a.attempts||0)+1,updatedAt:stamp,points:0,completedAt:0,feedback:''};
  let value;
  if(q.mode==='code'){
   // Source text is saved only; it is never interpreted or executed.
   const code=str(d.code,12000);value={...base,status:'submitted',code};
  }else{
   need(Number.isInteger(d.selected),'Choose an answer.');const selected=integer(d.selected,0,3),ok=selected===q.correct;
   value={...base,status:ok?'completed':'retry',selected,points:ok?q.points:0,completedAt:ok?stamp:0,feedback:ok?(q.explanation||'Correct!'):'Not quite. Review the topic and try again.'};
  }
  t.set(ref,value);return learningReceipt(value);
 });
}
async function learningReviews(u,d){
 role(u,'faculty');const q=await owned('learning_challenges',d.challengeId,u);need(q.mode==='code'&&q.collegeId===u.collegeId&&facultyScope(u,q.departmentId),'Challenge unavailable.','permission-denied');
 const submissions=rows(await c('learning_attempts').where('challengeId','==',q.id).get()).filter(a=>a.ownerUid===u.uid&&a.collegeId===u.collegeId&&facultyScope(u,a.departmentId));
 const users=submissions.length?await db.getAll(...submissions.map(a=>c('users').doc(a.studentUid))):[];
 return submissions.flatMap((a,i)=>{const p=users[i].data();return p&&p.role==='student'&&p.active===true&&!p.deletionPending&&p.collegeId===u.collegeId&&facultyScope(u,p.departmentId)&&p.departmentId===q.departmentId&&p.semesterId===q.semesterId?[{...learningReceipt(a),id:a.id,studentName:p.name,rollNumber:p.rollNumber||''}]:[];});
}
async function learningReview(u,d){
 role(u,'faculty');const key=id(d.id);need(['completed','revision'].includes(d.decision),'Invalid review decision.');const feedback=str(d.feedback,2000);
 return db.runTransaction(async t=>{
  const ref=c('learning_attempts').doc(key),s=await t.get(ref),a=s.data();need(s.exists&&a.mode==='code'&&a.ownerUid===u.uid&&a.collegeId===u.collegeId&&facultyScope(u,a.departmentId),'Not your submission.','permission-denied');
  const [qs,ps]=await Promise.all([t.get(c('learning_challenges').doc(a.challengeId)),t.get(c('users').doc(a.studentUid))]);const q=qs.data(),p=ps.data();
  need(qs.exists&&q.ownerUid===u.uid&&q.collegeId===u.collegeId&&facultyScope(u,q.departmentId)&&ps.exists&&p.active===true&&!p.deletionPending&&p.role==='student'&&p.collegeId===u.collegeId&&facultyScope(u,p.departmentId)&&p.departmentId===q.departmentId&&p.semesterId===q.semesterId,'Submission unavailable.','permission-denied');
  need(a.status==='submitted'&&Number(d.expectedUpdatedAt)===a.updatedAt,'Submission changed; refresh before reviewing.','failed-precondition');
  const stamp=now();const patch={status:d.decision,feedback,points:d.decision==='completed'?q.points:0,completedAt:d.decision==='completed'?stamp:0,updatedAt:Math.max(stamp,a.updatedAt+1)};
  t.update(ref,patch);return {ok:true,...learningReceipt({...a,...patch})};
 });
}
function learningAchievements(attempts,records,stamp=now()){
 const done=attempts.filter(a=>a.status==='completed'&&a.completedAt>0),practice=done.filter(a=>a.kind==='practice').length,coding=done.filter(a=>a.kind==='coding').length;
 const points=done.reduce((n,a)=>n+(a.points||0),0),days=new Set(done.map(a=>learningDayNumber(learningDay(a.completedAt))));
 const today=learningDayNumber(learningDay(stamp));let cursor=days.has(today)?today:today-1,streak=0;while(days.has(cursor)){streak++;cursor--;}
 const badges=[['first','First Step','Complete one learning challenge',done.length>=1],['practice','Practice Champion','Complete five practice questions',practice>=5],['coding','Code Explorer','Complete five coding challenges',coding>=5],['streak','Consistent Learner','Complete challenges on three consecutive days',streak>=3],['perfect','Perfect Score','Earn 100% on a published assessment',records.some(r=>r.percentage===100)],['academic','Academic Star','Pass five published assessments',records.filter(r=>r.passed===true).length>=5],['points','Rising Star','Earn 100 learning points',points>=100]].map(([id,name,description,earned])=>({id,name,description,earned}));
 return {points,level:Math.floor(points/100)+1,streak,practice,coding,completed:done.length,badges};
}
async function learningSummary(u){
 role(u,'student');const [attempts,perf]=await Promise.all([c('learning_attempts').where('studentUid','==',u.uid).get().then(rows),performance(u,{})]);
 return {...learningAchievements(attempts,perf.records),records:perf.records,history:attempts.map(a=>{const {code,feedback,...r}=learningReceipt(a);return r;}).sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,30)};
}
async function skillPassport(u){await learningGuard(u);const [p,summary,dept,sem,college]=await Promise.all([myProfile(u),learningSummary(u),get('departments',u.departmentId),get('semesters',u.semesterId),get('colleges',u.collegeId)]);const fields=['bio','qualifications','skills','interests','achievements','certifications','careerGoal','projects','training','website','linkedin','github'];return {name:u.name,rollNumber:u.rollNumber||'',college:college.name||'',department:dept.name||'',semester:sem.name||'',section:u.section||'',details:Object.fromEntries(fields.map(k=>[k,p[k]||''])),summary:{points:summary.points,level:summary.level,practice:summary.practice,coding:summary.coding,badges:summary.badges,assessments:summary.records.length}};}
async function facultyInsights(u){
 role(u,'faculty');const [exams,results,sheets,challenges,attempts,students]=await Promise.all([ownList('exams',u),ownList('results',u),ownList('marks_sheets',u),ownList('learning_challenges',u),ownList('learning_attempts',u),eligible(u)]);
 const roster=new Set(students.map(s=>s.id)),scoped=challenges.filter(q=>q.collegeId===u.collegeId&&facultyScope(u,q.departmentId)),ids=new Set(scoped.map(q=>q.id)),learn=attempts.filter(a=>ids.has(a.challengeId)&&roster.has(a.studentUid));
 const allowedExams=new Set(exams.filter(e=>e.collegeId===u.collegeId&&facultyScope(u,e.departmentId)).map(e=>e.id));const records=results.filter(r=>allowedExams.has(r.examId)&&roster.has(r.studentUid)&&Number.isFinite(r.percentage));
 const groups=new Map();for(const r of records){const e=exams.find(x=>x.id===r.examId),key=e.subjectId||e.subjectName||e.id;const g=groups.get(key)||{subject:e.subjectName||e.title,count:0,sum:0};g.count++;g.sum+=r.percentage;groups.set(key,g);}
 return {eligible:students.length,assessments:sheets.filter(s=>s.collegeId===u.collegeId&&facultyScope(u,s.departmentId)).length,publishedChallenges:scoped.filter(q=>q.published).length,learningCompletions:learn.filter(a=>a.status==='completed').length,reviewPending:learn.filter(a=>a.status==='submitted').length,average:records.length?Math.round(records.reduce((n,r)=>n+r.percentage,0)/records.length*100)/100:null,subjects:[...groups.values()].map(g=>({subject:g.subject,count:g.count,average:Math.round(g.sum/g.count*100)/100}))};
}
async function controlCentre(u){
 role(u,'superadmin');
 // Bounded reads keep the dashboard affordable. Mark capped samples explicitly.
 const names=['colleges','departments','users','exams','exam_attempts','resources','email_outbox','learning_challenges','learning_attempts','marks_sheets','results'];
 const collections=await Promise.all(names.map(name=>c(name).limit(2001).get().then(rows)));const data=Object.fromEntries(names.map((n,i)=>[n,collections[i].slice(0,2000)]));
 const capped=names.filter((n,i)=>collections[i].length>2000),activeUsers=data.users.filter(p=>p.active===true&&!p.deletionPending);
 const stats={colleges:data.colleges.length,departments:data.departments.length,students:activeUsers.filter(p=>p.role==='student').length,faculty:activeUsers.filter(p=>p.role==='faculty').length,publishedExams:data.exams.filter(e=>e.status==='published').length,activeAttempts:data.exam_attempts.filter(a=>a.status==='active'&&a.deadline>now()).length,resources:data.resources.filter(r=>r.type!=='app'&&r.status==='published').length,appReleases:data.resources.filter(r=>r.type==='app'&&r.status==='published').length,emailPending:data.email_outbox.filter(e=>e.status==='pending').length,emailSent:data.email_outbox.filter(e=>e.status==='sent').length,emailFailed:data.email_outbox.filter(e=>e.status==='failed').length,learningChallenges:data.learning_challenges.filter(q=>q.published).length,learningCompletions:data.learning_attempts.filter(a=>a.status==='completed').length,marksSheets:data.marks_sheets.length};
 const released=new Map(data.exams.filter(e=>e.resultsPublished===true).map(e=>[e.id,e])), averages=new Map();
 for(const r of data.results){const e=released.get(r.examId);if(!e||r.ownerUid!==e.ownerUid||!Number.isFinite(r.percentage))continue;const key=e.collegeId+':'+e.departmentId,g=averages.get(key)||{sum:0,count:0};g.sum+=r.percentage;g.count++;averages.set(key,g);}
 return {stats,capped,colleges:data.colleges.map(({id,name})=>({id,name:name||id})),departments:data.departments.map(d=>{const g=averages.get(d.collegeId+':'+d.id);return {id:d.id,name:d.name||d.id,collegeId:d.collegeId,students:activeUsers.filter(p=>p.role==='student'&&p.departmentId===d.id&&p.collegeId===d.collegeId).length,faculty:activeUsers.filter(p=>p.role==='faculty'&&p.collegeId===d.collegeId&&assignedDepartmentIds(p).includes(d.id)).length,publishedExams:data.exams.filter(e=>e.departmentId===d.id&&e.collegeId===d.collegeId&&e.status==='published').length,average:g?Math.round(g.sum/g.count*100)/100:null,resultCount:g?.count||0};})};
}

const actions = {
    learningList,learningCreate,learningBulkImport,learningVisibility,learningSubmit,learningReviews,learningReview,learningSummary,skillPassport,facultyInsights,controlCentre,

    list,
    master,
    academic,

    createUser,
    userStatus,
    updateUser,

    assignFacultyBranches,
    myProfile, saveMyProfile,
    changeInitialPassword, requirePasswordChange, resourceDraft, resourceList, resourcePublish, resourceHide, marksOverview, marksImport, marksVisibility, performance, deleteFaculty, emailStatus, emailRetry,

    deleteStudent,

    questions,
    questionList,
    removeQuestion,

    saveExam,
    examEditInfo,
    editPublishedDetails,
    publish,

    studentExams,
    start,
    attemptAction,

    monitor,
    allowReattempt,
    facultyControl,

    release,
    results,
    resultDetail,

    sendNotification,
    notificationRead,
    token,

    profile: async u =>
        cleanUser(u)
};

/* =====================================================
   MAIN TTEP API
===================================================== */

exports.ttepApi = onCall({

    region: 'asia-south1',

    invoker: 'public',

    cors: true,

    timeoutSeconds: 120,

    memory: '512MiB',

    maxInstances: 5

}, async request => {

    const data = request.data || {};

    let stage = 'authentication';

    try {

        need(
            request.auth,
            'Login required.',
            'unauthenticated'
        );

        const uid = request.auth.uid;

        stage = 'profile-read';

        const s = await c('users')
            .doc(uid)
            .get();

        need(
            s.exists &&
            s.data().active === true,
            'TTEP account is not active.',
            'permission-denied'
        );

        const u = {
            ...s.data(),
            uid
        };

        if (u.role !== 'superadmin') {

            stage = 'institution-read';

            const refs = [

                c('colleges')
                    .doc(id(u.collegeId)),

                c('departments')
                    .doc(id(u.departmentId))
            ];

            if (u.role === 'student') {

                refs.push(
                    c('semesters')
                        .doc(id(u.semesterId))
                );
            }

            const institutions =
                await db.getAll(...refs);

            need(
                institutions.every(x =>
                    x.exists &&
                    x.data().active === true
                ),
                'Your institution or semester is inactive.',
                'permission-denied'
            );

            need(
                institutions[1].data().collegeId ===
                u.collegeId,
                'Your department does not belong to your college.',
                'permission-denied'
            );

            if (u.role === 'student') {

                need(
                    institutions[2].data().departmentId ===
                    u.departmentId,
                    'Your semester does not belong to your department.',
                    'permission-denied'
                );
            }

            /* =========================================
               VERIFY MULTIPLE FACULTY DEPARTMENTS
            ========================================= */

            if (u.role === 'faculty') {

                const extra = assignedDepartmentIds(u)

                    .filter(x =>
                        x !== u.departmentId
                    );

                const docs = extra.length

                    ? await db.getAll(
                        ...extra.map(x =>
                            c('departments').doc(x)
                        )
                    )

                    : [];

                u.departmentIds = [

                    u.departmentId,

                    ...docs.filter(x =>

                        x.exists &&

                        x.data().active === true &&

                        x.data().collegeId === u.collegeId

                    ).map(x => x.id)
                ];
            }
        }

        need(
            typeof data.action === 'string' &&
            Object.hasOwn(actions, data.action),
            'Unknown operation.'
        );

        stage = data.action;
        need(!u.deletionPending,'Account deletion is pending.','permission-denied');
        if(u.mustChangePassword===true && ['student','faculty'].includes(u.role))need(['changeInitialPassword','profile'].includes(data.action),'Change your temporary password first.','failed-precondition');
        return await actions[data.action](u,data.payload || {},request);

    } catch (e) {

        if (e instanceof HttpsError) {
            throw e;
        }

        const reference =
            require('node:crypto').randomUUID();

        const code =
            String(e?.code ?? 'unknown');

        console.error(
            'TTEP backend failure',
            {
                reference,
                stage,
                code,
                name: e?.name
            }
        );

        if (
            code === '7' ||
            code === 'PERMISSION_DENIED' ||
            code === 'permission-denied' ||
            code === '16' ||
            code === 'UNAUTHENTICATED'
        ) {

            throw new HttpsError(

                'failed-precondition',

                'TTEP backend cannot access a required Firebase service. Ask the administrator to verify runtime service-account permissions.',

                {
                    reference
                }
            );
        }

        if (
            code === '5' ||
            code === 'NOT_FOUND' ||
            code === 'not-found'
        ) {

            throw new HttpsError(

                'failed-precondition',

                'TTEP backend could not find a required Firebase resource. Verify the default Firestore database and project configuration.',

                {
                    reference
                }
            );
        }

        if (
            code === '9' ||
            code === 'FAILED_PRECONDITION' ||
            code === 'failed-precondition'
        ) {

            throw new HttpsError(

                'failed-precondition',

                'A Firebase backend prerequisite is missing. Check Cloud Functions logs and Firestore configuration.',

                {
                    reference
                }
            );
        }

        if (
            code === '14' ||
            code === 'UNAVAILABLE' ||
            code === 'unavailable'
        ) {

            throw new HttpsError(

                'unavailable',

                'Firebase backend temporarily unavailable. Please retry.',

                {
                    reference
                }
            );
        }

        throw new HttpsError(

            'internal',

            'TTEP backend operation failed. Contact the administrator with the reference ID.',

            {
                reference
            }
        );
    }
});

/* =====================================================
   AUTOMATIC EXPIRED EXAM SUBMISSION
===================================================== */

exports.ttepFinalizeExpired = onSchedule({

    region,

    schedule: 'every 1 minutes',

    timeoutSeconds: 120

}, async () => {

    for (
        let pass = 0;
        pass < 5;
        pass++
    ) {

        const s = await c('exam_attempts')

            .where('status', '==', 'active')

            .where('deadline', '<=', now())

            .limit(200)

            .get();

        if (s.empty) break;

        for (
            let i = 0;
            i < s.docs.length;
            i += 20
        ) {

            await Promise.all(

                s.docs.slice(i, i + 20)

                    .map(x =>

                        db.runTransaction(async t => {

                            const fresh =
                                await t.get(x.ref);

                            if (

                                fresh.exists &&

                                fresh.data().status === 'active' &&

                                fresh.data().deadline <= now()

                            ) {

                                finalize(
                                    t,
                                    x.ref,
                                    fresh.data(),
                                    'time-expired'
                                );
                            }
                        })
                    )
            );
        }
    }
});