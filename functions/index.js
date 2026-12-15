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

async function academic(u, d) {

    role(u, 'faculty');

    const name = d.kind;

    need(
        [
            'courses',
            'subjects',
            'exam_sessions'
        ].includes(name),
        'Unknown academic record.'
    );

    const previous = d.id
        ? await owned(name, d.id, u)
        : null;

    let departmentId =
        previous?.departmentId ||
        d.departmentId ||
        u.departmentId;

    let subjectFields = {};

    if (name === 'subjects') {

        const course = await owned(
            'courses',
            d.courseId,
            u
        );

        const sem = await get(
            'semesters',
            d.semesterId
        );

        departmentId = sem.departmentId;

        need(
            course.active &&
            course.collegeId === u.collegeId &&
            facultyScope(u, course.departmentId) &&
            sem.active &&
            facultyScope(u, departmentId),
            'Invalid course or semester.'
        );

        need(
            !previous ||
            previous.departmentId === departmentId,
            'Cannot move an existing subject to another department.'
        );

        subjectFields = {
            courseId: course.id,
            semesterId: sem.id,
            code: str(d.code, 40)
        };
    }

    need(
        facultyScope(u, departmentId),
        'Department not assigned to you.',
        'permission-denied'
    );

    const dept = await get(
        'departments',
        departmentId
    );

    need(
        dept.active &&
        dept.collegeId === u.collegeId,
        'Invalid department.'
    );

    let data = {
        name: str(d.name),
        ownerUid: u.uid,
        collegeId: u.collegeId,
        departmentId,
        active: d.active !== false,
        ...subjectFields
    };

    if (name === 'exam_sessions') {

        data = {
            ...data,
            academicYear: str(d.academicYear, 30),
            description: opt(d.description)
        };
    }

    return {
        id: await save(name, d.id, data)
    };
}

/* =====================================================
   QUESTION BANK
===================================================== */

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

    return {

        recipients:
            people.length,

        pushSent:
            sent
    };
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

        return (await allList(name))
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

const actions = {

    list,
    master,
    academic,

    createUser,
    userStatus,
    updateUser,

    assignFacultyBranches,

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

        return await actions[data.action](
            u,
            data.payload || {}
        );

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