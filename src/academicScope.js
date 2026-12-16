// Keep filtering logic independent of React so it can be tested without Firebase.
export const byId = (items, id) => items.find(x => x.id === id);
export const labelOf = (items, id) => byId(items, id)?.name || (id ? `Unavailable (${id})` : 'Not linked');
export const subjectDepartment = (subject, semesters) => byId(semesters, subject?.semesterId)?.departmentId || subject?.departmentId || '';
export const subjectLabel = (subject, departments, semesters, courses) => [subject.name, subject.code, labelOf(departments, subjectDepartment(subject, semesters)), labelOf(semesters, subject.semesterId), subject.courseId && labelOf(courses, subject.courseId)].filter(Boolean).join(' · ');
export const examScope = (exam, subjects, semesters) => {
  const subject = byId(subjects, exam.subjectId);
  return {...exam, departmentId: exam.departmentId || subjectDepartment(subject, semesters), courseId: exam.courseId || subject?.courseId || '', semesterId: exam.semesterId || subject?.semesterId || ''};
};
export const matchesScope = (record, filters) => ['departmentId','courseId','semesterId','subjectId','sessionId'].every(k => !filters[k] || record[k] === filters[k]);
export const emptyScope = () => ({departmentId:'',courseId:'',semesterId:'',subjectId:'',sessionId:''});
export function changeScope(filters, key, value) {
  const order = ['departmentId','courseId','semesterId','subjectId','sessionId'];
  return {...filters,...Object.fromEntries(order.slice(order.indexOf(key)+1).map(k=>[k,''])),[key]:value};
}
// Older sessions were department-wide. Only explicitly linked sessions are course/semester specific.
export const sessionMatches = (session, departmentId, courseId, semesterId) => session.departmentId === departmentId && (!session.courseId || session.courseId === courseId) && (!session.semesterId || session.semesterId === semesterId);
export const studentsForScope = (students, filters, courses) => {
  const course=byId(courses,filters.courseId);
  if(filters.courseId&&!course)return [];
  return students.filter(s => (!filters.departmentId || s.departmentId===filters.departmentId) && (!course || s.departmentId===course.departmentId) && (!filters.semesterId || s.semesterId===filters.semesterId));
};
