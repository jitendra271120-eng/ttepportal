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
 return {challenges,attempts,dailyId:base[learningDayNumber(learningDay(now()))%base.length].id};
}
async function learningCreate(u,d){
 role(u,'faculty');const kind=learningKind(d.kind),departmentId=id(d.departmentId),semesterId=id(d.semesterId);
 need(facultyScope(u,departmentId),'Department not assigned.','permission-denied');
 const [dept,sem]=await Promise.all([get('departments',departmentId),get('semesters',semesterId)]);
 need(dept.active===true&&dept.collegeId===u.collegeId&&sem.active===true&&sem.departmentId===departmentId,'Invalid department or semester.');
 need(['objective','code'].includes(d.mode),'Invalid challenge type.');const mode=d.mode;need(kind==='coding'||mode==='objective','Practice questions must be objective.');
 const title=str(d.title,120),topic=str(d.topic,80),prompt=str(d.prompt,6000);
 let body={};
 if(mode==='objective'){
  need(Array.isArray(d.options)&&d.options.length===4,'Enter four options.');const options=d.options.map(v=>str(v,500));need(new Set(options).size===4,'Options must be distinct.');
  need(Number.isInteger(d.correct),'Select the correct option.');body={options,correct:integer(d.correct,0,3),explanation:opt(d.explanation,1500)};
 }else body={starter:opt(d.starter,6000),rubric:str(d.rubric,2000)};
 const ref=c('learning_challenges').doc();await ref.set({kind,mode,title,topic,prompt,...body,ownerUid:u.uid,collegeId:u.collegeId,departmentId,semesterId,published:d.published===true,points:kind==='coding'?20:10,createdAt:now()});
 await audit(u,'createLearningChallenge',ref.id);return {id:ref.id};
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
    learningList,learningCreate,learningVisibility,learningSubmit,learningReviews,learningReview,learningSummary,skillPassport,facultyInsights,controlCentre,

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