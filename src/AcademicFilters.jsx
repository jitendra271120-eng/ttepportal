import React from 'react';
import {Select,ErrorText,useList} from './ui';
import {byId,labelOf,subjectDepartment,subjectLabel,changeScope,matchesScope,examScope} from './academicScope';
export function useAcademicMasters(){
  const departments=useList('departments'),courses=useList('courses'),semesters=useList('semesters');
  return {departments:departments.data,courses:courses.data,semesters:semesters.data,error:departments.error||courses.error||semesters.error,loading:departments.loading||courses.loading||semesters.loading};
}
export function ScopeFilters({masters,filters,onChange,subjects,exams,showCourse=true,showSemester=true,showSubject=false,showSession=false}){
  const {departments,courses,semesters}=masters;
  const choose=(k,v)=>onChange(changeScope(filters,k,v));
  const isReport=Array.isArray(exams);
  const examRows=(exams||[]).map(x=>examScope(x,subjects||[],semesters));
  const branchExams=examRows.filter(x=>!filters.departmentId||x.departmentId===filters.departmentId);
  const courseOptions=courses.filter(x=>x.departmentId===filters.departmentId&&(!isReport||branchExams.some(e=>e.courseId===x.id)));
  const semesterOptions=semesters.filter(x=>x.departmentId===filters.departmentId&&(!isReport||branchExams.some(e=>e.semesterId===x.id&&(!filters.courseId||e.courseId===filters.courseId))));
  const matchingSubjects=(subjects||[]).filter(x=>matchesScope({...x,departmentId:subjectDepartment(x,semesters),subjectId:x.id}, {...filters,subjectId:'',sessionId:''})&&(!isReport||branchExams.some(e=>e.subjectId===x.id&&matchesScope(e,{...filters,subjectId:'',sessionId:''}))));
  const scopedExams=examRows.filter(x=>matchesScope(x,{...filters,sessionId:''}));
  const sessions=[...new Map(scopedExams.map(x=>[x.sessionId,{id:x.sessionId,name:x.sessionName||x.sessionId}])).values()].filter(x=>x.id);
  return <><ErrorText error={masters.error}/><div className="ttep-scope-grid">
    <Select label="Department / Branch" placeholder="All assigned branches" options={departments} value={filters.departmentId} onChange={v=>choose('departmentId',v)}/>
    {showCourse&&<Select label="Course" placeholder="All courses" disabled={!filters.departmentId} options={courseOptions} value={filters.courseId} onChange={v=>choose('courseId',v)}/>}
    {showSemester&&<Select label="Semester / Year" placeholder="All semesters" disabled={!filters.departmentId} options={semesterOptions} value={filters.semesterId} onChange={v=>choose('semesterId',v)}/>}
    {showSubject&&<Select label="Subject" placeholder="All subjects" disabled={!filters.departmentId} options={matchingSubjects.map(x=>({...x,name:subjectLabel(x,departments,semesters,courses)}))} value={filters.subjectId} onChange={v=>choose('subjectId',v)}/>}
    {showSession&&<Select label="Exam session" placeholder="All exam sessions" disabled={!filters.departmentId} options={sessions} value={filters.sessionId} onChange={v=>choose('sessionId',v)}/>}
  </div></>;
}
