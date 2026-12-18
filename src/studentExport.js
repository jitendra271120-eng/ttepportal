// Export only the roster already authorized and filtered by the caller.
const label = (items, id) => items.find(item => item.id === id)?.name || (id ? `Unavailable (${id})` : '');
export const studentExportHeaders = ['Roll Number','Name','Department / Branch','Semester / Year','Section','Email','Status'];
export function studentExportRows(students, {departments=[], semesters=[], colleges}={}) {
  return students.map(student => {
    const row = [String(student.rollNumber ?? ''), student.name ?? '', label(departments, student.departmentId), label(semesters, student.semesterId), student.section ?? '', student.email ?? '', student.deletionPending ? 'Deletion pending' : student.active ? 'Active' : 'Inactive'];
    if (colleges) row.splice(2,0,label(colleges,student.collegeId));
    return row;
  });
}
export function studentExportFilename(prefix) {
  return `${prefix}-Students-${new Date().toISOString().slice(0,10)}`;
}
