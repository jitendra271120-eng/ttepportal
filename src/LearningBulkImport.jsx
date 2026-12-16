import React,{useState,useRef} from 'react';
import {Download,FileSpreadsheet} from 'lucide-react';
import {api} from './firebase';
import {Modal,Select,Check,ErrorText,useList,useMutation,Field} from './ui';
import {readLearningWorkbook,learningTemplateName,MAX_LEARNING_ROWS} from './learningImport';
export function LearningTemplateLink({kind}){return <a className="button secondary" href={import.meta.env.BASE_URL+'templates/'+learningTemplateName(kind)} download={learningTemplateName(kind)}><Download size={16}/> Excel template</a>}
export default function LearningBulkImport({kind,initialDepartment='',initialSemester='',onClose,onSaved}){
 const departments=useList('departments'),semesters=useList('semesters'),[department,D]=useState(initialDepartment),[semester,S]=useState(initialSemester),[published,P]=useState(true),[file,F]=useState(null),[items,I]=useState([]),[result,R]=useState(null),m=useMutation();const lock=useRef(false);
 const validScope=departments.data.some(x=>x.id===department)&&semesters.data.some(x=>x.id===semester&&x.departmentId===department);
 const resetFile=()=>{I([]);R(null);m.setError('');};
 async function choose(e){const next=e.target.files?.[0]||null;F(next);resetFile();if(!next)return;lock.current=true;try{const rows=await m.run(()=>readLearningWorkbook(next,kind));if(rows)I(rows);}finally{lock.current=false;}}
 async function submit(e){e.preventDefault();if(lock.current||m.busy||!validScope||!items.length||result)return;lock.current=true;try{const response=await m.run(()=>api('learningBulkImport',{kind,departmentId:department,semesterId:semester,published,items}));if(response){R(response);onSaved();}}finally{lock.current=false;}}
 return <Modal title={'Bulk import · '+(kind==='coding'?'Coding Arena':'Practice Arena')} onClose={()=>{if(!m.busy&&!lock.current)onClose()}}>
 <div className="lh-form-stack"><div className="lh-import-intro"><FileSpreadsheet size={26}/><div><strong>Upload up to {MAX_LEARNING_ROWS} questions at once</strong><p className="muted">Download the template, fill its Questions sheet and select the target batch. Samples are on a separate sheet and are not imported.</p></div></div><LearningTemplateLink kind={kind}/>
 <ErrorText error={m.error||departments.error||semesters.error}/>
 {result?<div className="lh-form-stack"><p role="status"><strong>{result.alreadyImported?'Already imported — no duplicate questions created.':result.count+' questions imported successfully.'}</strong></p><p className="muted">{result.alreadyImported?'Use the arena table to manage existing publication status.':result.published?'Published to the selected batch.':'Saved as drafts. Publish from the arena table.'}</p><button onClick={onClose}>Done</button></div>:<form className="lh-form-stack" onSubmit={submit}>
 <div className="form-grid"><Select label="Department / branch" required disabled={m.busy} options={departments.data} value={department} onChange={v=>{D(v);S('')}}/><Select label="Semester / batch" required disabled={!department||m.busy} options={semesters.data.filter(x=>x.departmentId===department)} value={semester} onChange={S}/></div>
 <p className="muted">Answer indexes: 0 = A, 1 = B, 2 = C, 3 = D. {kind==='coding'?'Use objective for output/MCQ or code for manually reviewed code-writing challenges.':'Practice questions require four distinct options.'}</p>
 <Field label="Excel workbook (.xlsx)"><input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={m.busy} onChange={choose}/></Field>
 {file&&<small className="muted">{file.name}</small>}
 {items.length>0&&<div className="lh-import-preview"><strong>{items.length} valid questions · preview of first {Math.min(10,items.length)}</strong><div className="table-scroll"><table><thead><tr><th>Excel row</th><th>Title</th><th>Topic</th><th>Type</th></tr></thead><tbody>{items.slice(0,10).map(r=><tr key={r.row}><td>{r.row}</td><td>{r.title}</td><td>{r.topic}</td><td>{r.mode==='code'?'Code writing':'MCQ'}</td></tr>)}</tbody></table></div></div>}
 <fieldset disabled={m.busy} className="lh-import-check"><Check label="Publish all imported questions to this batch immediately" checked={published} onChange={P}/></fieldset><p className="muted">The entire file is validated before saving. Re-uploading the same content for the same batch will not create duplicates.</p><button disabled={m.busy||!validScope||!items.length}>{m.busy?'Processing…':`Import ${items.length||''} questions`}</button>
 </form>}</div></Modal>
}
