// Integrate with the existing authenticated ttepApi handler (asia-south1).
// actorUid MUST come from a verified Firebase ID token, never request.body.
const validId = x => typeof x === 'string' && x.length > 0 && x.length <= 1500 && !x.includes('/') && x !== '.' && x !== '..';
function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function assignedDepartmentIds(profile) {
  return [...new Set([profile?.departmentId, ...(Array.isArray(profile?.departmentIds) ? profile.departmentIds : [])].filter(validId))];
}
function facultyCanAccessDepartment(profile, record) {
  return Boolean(profile?.role === 'faculty' && profile.active === true && profile.collegeId && record?.collegeId === profile.collegeId && assignedDepartmentIds(profile).includes(record.departmentId));
}
async function assignFacultyBranches(db, actorUid, body = {}) {
  if (!validId(actorUid)) fail(401, 'Authentication required');
  const { facultyId, departmentIds, expectedPrimary } = body;
  if (!validId(facultyId) || !validId(expectedPrimary) || !Array.isArray(departmentIds) || !departmentIds.length || departmentIds.length > 100 || !departmentIds.every(validId)) fail(400, 'Invalid department assignment');
  const ids = [...new Set(departmentIds)];
  const actorRef = db.collection('ttep_users').doc(actorUid);
  const targetRef = db.collection('ttep_users').doc(facultyId);
  return db.runTransaction(async tx => {
    const actor = (await tx.get(actorRef)).data();
    if (actor?.role !== 'superadmin' || actor.active !== true) fail(403, 'Super Admin access required');
    const target = (await tx.get(targetRef)).data();
    if (!target || target.role !== 'faculty') fail(404, 'Faculty record not found');
    if (!validId(target.collegeId) || target.departmentId !== expectedPrimary) fail(409, 'Faculty details changed. Refresh and try again.');
    if (!ids.includes(target.departmentId)) fail(400, 'Keep the primary department assigned');
    const docs = await Promise.all(ids.map(id => tx.get(db.collection('ttep_departments').doc(id))));
    if (docs.some(s => !s.exists || s.data().collegeId !== target.collegeId)) fail(400, 'All departments must belong to the faculty college');
    const ordered = [target.departmentId, ...ids.filter(id => id !== target.departmentId)];
    tx.update(targetRef, { departmentIds: ordered, departmentAssignmentsUpdatedAt: new Date(), departmentAssignmentsUpdatedBy: actorUid });
    return { facultyId, departmentIds: ordered };
  });
}
module.exports = { assignFacultyBranches, assignedDepartmentIds, facultyCanAccessDepartment };
