import React,{useState,useEffect,useRef} from 'react';
import {Camera,UserRound,GraduationCap,BriefcaseBusiness,Link2,Save,Trash2,LockKeyhole,RefreshCw} from 'lucide-react';
import {sendPasswordResetEmail} from 'firebase/auth';
import {auth,api} from './firebase';
import {Page,Field,ErrorText,useList,useMutation,lookup,fmt} from './ui';
import './profilePage.css';

const common=[['bio','About me / Bio',1500,true],['phone','Contact number',30],['location','City / Location',120],['qualifications','Qualifications / Education',1000,true],['skills','Skills',700,true],['interests','Interests',700,true],['achievements','Achievements & awards',1000,true],['certifications','Certifications',1000,true]];
const faculty=[['designation','Professional designation (self-reported)',120],['specialization','Specialization',300],['experience','Teaching / industry experience',500,true],['researchInterests','Research interests',700,true]];
const student=[['careerGoal','Career objective',500,true],['projects','Projects / portfolio summary',1000,true],['training','Internships / industrial training',700,true]];
const links=[['website','Personal website / Portfolio',2000],['linkedin','LinkedIn profile URL',2000],['github','GitHub profile URL',2000]];
const roleNames={faculty:'Faculty',student:'Student',superadmin:'Super Admin'};
export function ProfileAvatar({user,photo,large=false}){
 const [broken,B]=useState(false);useEffect(()=>B(false),[photo]);
 return <span className={'avatar ttep-profile-avatar'+(large?' ttep-avatar-large':'')} aria-hidden="true">{!broken&&typeof photo==='string'&&photo.startsWith('data:image/jpeg;base64,')?<img alt="" src={photo} onError={()=>B(true)}/>:user.name?.trim().slice(0,2).toUpperCase()||'U'}</span>;
}
async function compressPhoto(file){
 if(!file||!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>10*1024*1024)throw Error('Choose a JPG, PNG or WebP image up to 10 MB.');
 const url=URL.createObjectURL(file);
 try{
  const image=await new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>resolve(img);img.onerror=()=>reject(Error('Unable to open this image.'));img.src=url;});
  if(!image.naturalWidth||!image.naturalHeight)throw Error('Invalid image.');
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');if(!ctx)throw Error('Photo editing is not available in this browser.');
  const ratio=Math.min(1,320/Math.max(image.naturalWidth,image.naturalHeight));
  canvas.width=Math.max(1,Math.round(image.naturalWidth*ratio));canvas.height=Math.max(1,Math.round(image.naturalHeight*ratio));
  ctx.fillStyle='#ffffff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);
  for(const quality of [.86,.72,.56,.4,.25]){const result=canvas.toDataURL('image/jpeg',quality);if(result.startsWith('data:image/jpeg;base64,')&&result.length<=120000)return result;}
  throw Error('Photo is too large after compression. Choose a smaller image.');
 }finally{URL.revokeObjectURL(url);}
}
function ProfileForm({user,profile,onSaved}){
 const fields=[...common,...(user.role==='faculty'?faculty:user.role==='student'?student:[]),...links];
 const initial=()=>Object.fromEntries([...fields.map(([key])=>[key,profile[key]||'']),['photo',profile.photo||'']]);
 const [draft,D]=useState(initial),[baseline,BL]=useState(initial),[version,V]=useState(profile.updatedAt||0),[message,M]=useState(''),[photoBusy,PB]=useState(false),[photoError,PE]=useState('');
 const input=useRef(null),mutation=useMutation();
 const set=(key,value)=>{D(old=>({...old,[key]:value}));M('');};
 const reset=()=>{D(initial());BL(initial());V(profile.updatedAt||0);M('');PE('');mutation.setError('');};
 const changed=fields.some(([key])=>draft[key]!==baseline[key])||draft.photo!==baseline.photo;
 function renderField([key,label,max,multiline]){return <Field key={key} label={label}>{multiline?<textarea rows={key==='bio'?4:3} maxLength={max} value={draft[key]} onChange={e=>set(key,e.target.value)}/>:<input type={links.some(x=>x[0]===key)?'url':key==='phone'?'tel':'text'} maxLength={max} placeholder={links.some(x=>x[0]===key)?'https://':''} value={draft[key]} onChange={e=>set(key,e.target.value)}/>}</Field>;}
 return <form className="ttep-profile-form" onSubmit={async e=>{e.preventDefault();M('');PE('');const result=await mutation.run(()=>api('saveMyProfile',{...draft,expectedUpdatedAt:version}));if(result){D(result.profile);BL(result.profile);V(result.updatedAt);onSaved();M('Your profile has been updated.');}}}>
  <ErrorText error={mutation.error||photoError}/>{message&&<div className="success" role="status">{message}</div>}
  <fieldset disabled={mutation.busy||photoBusy} className="ttep-profile-fieldset">
   <section className="panel ttep-profile-photo-panel"><ProfileAvatar user={user} photo={draft.photo} large/><div className="ttep-profile-photo-copy"><h2>Profile picture</h2><p className="muted">JPG, PNG or WebP, up to 10 MB. Automatically resized for your profile.</p><div className="ttep-profile-actions"><button className="secondary" type="button" onClick={()=>input.current?.click()}><Camera size={17}/>{photoBusy?'Preparing…':'Choose photo'}</button>{draft.photo&&<button className="secondary" type="button" onClick={()=>set('photo','')}><Trash2 size={16}/>Remove</button>}</div><input ref={input} type="file" accept="image/jpeg,image/png,image/webp" className="ttep-photo-input" aria-label="Choose profile picture" onChange={async e=>{const file=e.target.files?.[0];e.target.value='';if(!file)return;PB(true);PE('');try{set('photo',await compressPhoto(file));}catch(err){PE(err.message);}finally{PB(false);}}}/></div></section>
   <section className="panel ttep-profile-section"><h2><UserRound size={19}/> Personal information</h2><div className="ttep-profile-grid">{common.slice(0,3).map(renderField)}</div></section>
   <section className="panel ttep-profile-section"><h2><GraduationCap size={20}/> Education & skills</h2><div className="ttep-profile-grid">{common.slice(3).map(renderField)}</div></section>
   {user.role!=='superadmin'&&<section className="panel ttep-profile-section"><h2><BriefcaseBusiness size={19}/> {user.role==='faculty'?'Professional profile':'Career & projects'}</h2><div className="ttep-profile-grid">{(user.role==='faculty'?faculty:student).map(renderField)}</div></section>}
   <section className="panel ttep-profile-section"><h2><Link2 size={19}/> Professional links</h2><div className="ttep-profile-grid">{links.map(renderField)}</div><p className="muted">Use HTTPS links. These details are private to your account in this release.</p></section>
   <div className="ttep-profile-save"><span className="muted">{changed?'Unsaved changes':version?'Last saved: '+fmt(version):'No personal details saved yet'}</span><div className="ttep-profile-actions"><button type="button" className="secondary" onClick={()=>{if(!changed||window.confirm('Discard unsaved changes and reload the saved profile?'))window.location.reload();}}><RefreshCw size={15}/>Reload</button><button type="button" className="secondary" onClick={reset}>Reset changes</button><button disabled={!changed}><Save size={17}/>{mutation.busy?'Saving…':'Save profile'}</button></div></div>
  </fieldset>
 </form>;
}
export default function ProfilePage({user,source}){
 const colleges=useList('colleges'),departments=useList('departments'),semesters=useList('semesters');
 const [resetMessage,R]=useState(''),[resetError,E]=useState(''),[resetBusy,B]=useState(false);
 const data=source.data,ready=data&&!Array.isArray(data)&&typeof data.updatedAt==='number';
 const official=[['Registered name',user.name],['Email address',user.email],['Role',roleNames[user.role]],['Account status','Active'],...(user.role!=='superadmin'?[['College',lookup(colleges.data,user.collegeId)],['Primary department',lookup(departments.data,user.departmentId)]]:[]),...(user.role==='faculty'?[['Assigned branches',[...new Set([user.departmentId,...(user.departmentIds||[])])].filter(Boolean).map(x=>lookup(departments.data,x)).join(', ')]]:[]),...(user.role==='student'?[['Roll number',user.rollNumber],['Semester / batch',lookup(semesters.data,user.semesterId)],['Section',user.section||'—']]:[])];
 return <Page title="My Profile" subtitle="Manage your personal details, education and professional information"><div className="ttep-profile-layout"><aside className="ttep-profile-aside"><section className="panel ttep-profile-summary"><ProfileAvatar user={user} photo={ready?data.photo:''} large/><h2>{user.name}</h2><span className="status good">{roleNames[user.role]}</span><dl className="ttep-profile-official">{official.map(([k,v])=><React.Fragment key={k}><dt>{k}</dt><dd>{v||'—'}</dd></React.Fragment>)}</dl><p className="muted">Official academic details are managed by Super Admin and cannot be changed here.</p><ErrorText error={colleges.error||departments.error||semesters.error}/></section><section className="panel ttep-profile-section"><h2><LockKeyhole size={18}/> Account security</h2><p className="muted">Request a password reset link to your registered email.</p><ErrorText error={resetError}/>{resetMessage&&<p className="success" role="status">{resetMessage}</p>}<button className="secondary" disabled={resetBusy} onClick={async()=>{B(true);E('');R('');try{await sendPasswordResetEmail(auth,user.email);R('Password reset email requested.');}catch{E('Unable to request a password reset. Try again.');}finally{B(false);}}}>Change password via email</button></section></aside><div className="ttep-profile-main"><ErrorText error={source.error}/>{source.error&&<button className="secondary" onClick={source.reload}><RefreshCw size={16}/>Retry profile loading</button>}{ready?<ProfileForm key={user.uid} user={user} profile={data} onSaved={source.reload}/>:source.loading?<div className="panel">Loading your profile…</div>:null}</div></div></Page>;
}
