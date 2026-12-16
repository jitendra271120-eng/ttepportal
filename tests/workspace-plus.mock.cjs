const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),engine=require('../functions/engine');
const code=fs.readFileSync(require.resolve('../functions/index.js'),'utf8');
function setup(){
 const f={uid:'f',role:'faculty',name:'Faculty',email:'faculty@example.test',collegeId:'c',departmentId:'bca',departmentIds:['bca','mba'],active:true};
 const a={uid:'a',role:'superadmin',name:'Admin',active:true};
 const st=(uid,dept,semester,roll,collegeId='c')=>({uid,role:'student',active:true,collegeId,departmentId:dept,semesterId:semester,rollNumber:roll,name:uid,email:uid+'@example.test'});
 const s1=st('s1','bca','s1','1234567890001'),s2=st('s2','bca','s1','1234567890002'),s3=st('s3','mba','s2','1234567890003'),foreign=st('foreign','bca','s1','1234567890004','other');
 const data=new Map(Object.entries({'ttep_users/f':f,'ttep_users/a':a,'ttep_users/s1':s1,'ttep_users/s2':s2,'ttep_users/s3':s3,'ttep_users/foreign':foreign,'ttep_colleges/c':{active:true},'ttep_departments/bca':{active:true,collegeId:'c',name:'BCA'},'ttep_departments/mba':{active:true,collegeId:'c',name:'MBA'},'ttep_departments/other':{active:true,collegeId:'other'},'ttep_semesters/s1':{active:true,departmentId:'bca',collegeId:'c',name:'Semester 1'},'ttep_semesters/s2':{active:true,departmentId:'mba',collegeId:'c'},'ttep_courses/c1':{active:true,ownerUid:'f',departmentId:'bca',collegeId:'c',name:'BCA'},'ttep_courses/c2':{active:true,ownerUid:'f',departmentId:'mba',collegeId:'c'},'ttep_exam_sessions/session':{active:true,ownerUid:'f',collegeId:'c',departmentId:'bca',courseId:'c1',semesterId:'s1',academicYear:'2026-27',name:'CT1'},'ttep_subjects/sub':{active:true,ownerUid:'f',collegeId:'c',departmentId:'bca',courseId:'c1',semesterId:'s1',name:'Programming',code:'BBC103'},'ttep_exams/ex':{ownerUid:'f',collegeId:'c',departmentId:'bca',courseId:'c1',semesterId:'s1',subjectId:'sub',sessionId:'session',status:'published',studentIds:['s1'],resultsPublished:false,endAt:Date.now()+60000,title:'Quiz 1'}}));
 let seq=0,authWrites=[],fileMeta=new Map();const clone=x=>structuredClone(x);
 const snap=path=>({id:path.split('/').pop(),exists:data.has(path),data:()=>clone(data.get(path)),ref:doc(path)});
 const doc=path=>({path,id:path.split('/').pop(),get:async()=>snap(path),set:async(v,opts)=>data.set(path,clone(opts?.merge?{...data.get(path),...v}:v)),update:async v=>data.set(path,clone({...data.get(path),...v})),delete:async()=>data.delete(path)});
 const query=(name,filters=[],limit=Infinity)=>({doc:key=>doc(name+'/'+(key||'new'+(++seq))),add:async v=>{const ref=doc(name+'/new'+(++seq));await ref.set(v);return ref;},where:(k,o,v)=>query(name,[...filters,[k,o,v]],limit),limit:n=>query(name,filters,n),orderBy:()=>query(name,filters,limit),get:async()=>{const docs=[...data].filter(([k,v])=>k.startsWith(name+'/')&&k.split('/').length===2&&filters.every(([field,op,b])=>op==='array-contains'?v[field]?.includes(b):op==='=='?v[field]===b:v[field]<=b)).slice(0,limit).map(([k])=>snap(k));return {docs,empty:!docs.length,size:docs.length};}});
 const makeWriter=()=>{const writes=[];return {writes,get:r=>r.get(),set:(r,v)=>writes.push(()=>r.set(v)),update:(r,v)=>writes.push(()=>r.update(v)),create:(r,v)=>writes.push(()=>r.set(v)),delete:r=>writes.push(()=>r.delete()),commit:async()=>{for(const w of writes)await w();}};};
 const db={collection:query,getAll:async(...refs)=>Promise.all(refs.map(r=>r.get())),batch:makeWriter,runTransaction:async fn=>{const t=makeWriter();const result=await fn(t);await t.commit();return result;},recursiveDelete:async()=>{}};
 class HttpsError extends Error{constructor(code,message){super(message);this.code=code;}}
 const ctx={require:n=>n==='firebase-admin/app'?{initializeApp(){}}:n==='firebase-admin/firestore'?{getFirestore:()=>db}:n==='firebase-admin/auth'?{getAuth:()=>({updateUser:async(uid,patch)=>authWrites.push({uid,patch}),deleteUser:async uid=>authWrites.push({delete:uid})})}:n==='firebase-admin/messaging'?{}:n==='firebase-admin/storage'?{getStorage:()=>({bucket:()=>({file:path=>({getMetadata:async()=>{if(!fileMeta.has(path)){const e=Error('missing');e.code=404;throw e;}return [fileMeta.get(path)];}})})})}:n==='firebase-functions/v2/https'?{HttpsError,onCall:(o,f)=>f}:n==='firebase-functions/v2/scheduler'?{onSchedule:()=>{}}:n==='./engine'?engine:require(n),exports:{},Date,Buffer,console,URL,process};
 vm.runInNewContext(code+'\nthis.A={extensionScope,extensionAudience,resourceDraft,resourceList,resourcePublish,resourceHide,marksImport,marksOverview,marksVisibility,performance,changeInitialPassword,requirePasswordChange,deleteFaculty};',ctx);
 return {data,A:ctx.A,api:ctx.exports.ttepApi,f,a,s1,s2,s3,foreign,authWrites,fileMeta};
}
const scope={departmentId:'bca',courseId:'c1',semesterId:'s1',sessionId:'session',academicYear:'2026-27'};
const input={...scope,subjectId:'sub',title:'CT1',total:30,passPercentage:40,published:true,rows:[{rollNumber:'1234567890001',marks:24}]};
test('password required flag blocks normal API and requires recent authentication, clears after Auth update',async()=>{const {data,api,authWrites,s1}=setup();data.set('ttep_users/s1',{...s1,mustChangePassword:true});const request={auth:{uid:'s1',token:{auth_time:Math.floor(Date.now()/1000)}},data:{action:'performance'}};await assert.rejects(api(request),/temporary password/);await assert.rejects(api({...request,auth:{uid:'s1',token:{auth_time:1}},data:{action:'changeInitialPassword',payload:{password:'NewStrong123'}}}),/Sign in again/);await api({...request,data:{action:'changeInitialPassword',payload:{password:'NewStrong123'}}});assert.equal(authWrites[0].uid,'s1');assert.equal(data.get('ttep_users/s1').mustChangePassword,false);});
test('only superadmin can upload app release and Android requires APK',async()=>{const {A,a,f,s1}=setup();const d={type:'app',platform:'android',title:'TTEP',version:'2.0',fileName:'ttep.apk'};await assert.rejects(A.resourceDraft(f,d),/Access denied/);await assert.rejects(A.resourceDraft(s1,d),/Access denied/);await assert.rejects(A.resourceDraft(a,{...d,fileName:'file.pdf'}),/Unsupported/);const r=await A.resourceDraft(a,d);assert.equal(r.contentType,'application/vnd.android.package-archive');});
test('resource targeting filters college, branch, semester and explicit exam assignments; hidden resource is not returned',async()=>{const {A,f,s1,s2,s3,foreign,data}=setup();const d={...scope,type:'career',title:'Career',link:'https://example.test/jobs'};const draft=await A.resourceDraft(f,d);assert.equal((await A.resourceList(s1,{apps:false})).length,0);const pub=await A.resourcePublish(f,{id:draft.id});assert.equal(pub.recipients,1);assert.equal(pub.emailQueued.count,1);assert.equal((await A.resourceList(s1,{apps:false})).length,1);for(const u of [s2,s3,foreign])assert.equal((await A.resourceList(u,{apps:false})).length,0);assert.equal('recipientUids' in (await A.resourceList(s1,{apps:false}))[0],false);await A.resourceHide(f,{id:draft.id});assert.equal((await A.resourceList(s1,{apps:false})).length,0);});
test('scope validation rejects foreign department, mismatched course, semester, session and unsafe URLs',async()=>{const {A,f}=setup();for(const bad of [{departmentId:'other'},{courseId:'c2'},{semesterId:'s2'},{academicYear:'2025-26'}])await assert.rejects(A.extensionScope(f,{...scope,...bad},{marks:true}));await assert.rejects(A.resourceDraft(f,{...scope,type:'career',title:'Unsafe',link:'javascript:alert(1)'}),/HTTPS/);});
test('marks import validates complete rows and duplicates, keeps missing student blank, requires explicit replacement',async()=>{const {A,f}=setup();for(const bad of [[{rollNumber:'1234567890003',marks:24}],[{rollNumber:'1234567890001',marks:31}],[{rollNumber:'1234567890001',marks:''}],[input.rows[0],input.rows[0]]])await assert.rejects(A.marksImport(f,{...input,rows:bad}));const r=await A.marksImport(f,input);assert.equal(r.count,1);const overview=await A.marksOverview(f,scope);assert.equal(overview.students.length,2);assert.equal(overview.sheets.length,1);assert.equal(overview.sheets[0].entries[0].percentage,80);assert.equal(overview.sheets[0].entries[0].passed,true);await assert.rejects(A.marksImport(f,input),/already exists/);await A.marksImport(f,{...input,replace:true,rows:[{rollNumber:'1234567890001',marks:15}]});assert.equal((await A.marksOverview(f,scope)).sheets[0].entries[0].score,15);});
test('student performance returns only own published records and faculty cannot access foreign or unassigned students',async()=>{const {A,f,s1,s2,foreign,data}=setup();await A.marksImport(f,input);data.set('ttep_results/r',{ownerUid:'f',studentUid:'s1',examId:'ex',score:10,total:15,percentage:66.67,passed:true});assert.equal((await A.performance(s1,{studentUid:'s2'})).records.length,1);assert.equal((await A.performance(s2,{studentUid:'s1'})).records.length,0);assert.equal((await A.performance(f,{studentUid:'s1'})).records.length,2);await assert.rejects(A.performance(f,{studentUid:foreign.uid}),/outside assigned/);const id=(await A.marksOverview(f,scope)).sheets[0].id;await A.marksVisibility(f,{id,published:false});assert.equal((await A.performance(s1,{})).records.length,0);});
test('faculty deletion blocks active or upcoming published examinations and refuses non-admin',async()=>{const {A,a,f,authWrites}=setup();await assert.rejects(A.deleteFaculty(f,{id:'f',confirmation:'faculty@example.test',confirmSharedAuth:true}),/Access denied/);await assert.rejects(A.deleteFaculty(a,{id:'f',confirmation:'faculty@example.test',confirmSharedAuth:true}),/active\/upcoming/);assert.equal(authWrites.length,0);});

test('app release requires valid uploaded metadata and is visible only after Super Admin publishes; hidden release disappears',async()=>{const {A,a,f,s1,fileMeta}=setup();const d=await A.resourceDraft(a,{type:'app',platform:'android',title:'TTEP',version:'2.0',fileName:'TTEP.apk'});assert.equal((await A.resourceList(f,{apps:true})).length,0);await assert.rejects(A.resourcePublish(a,{id:d.id}),/Upload the file/);fileMeta.set(d.filePath,{size:10,contentType:'application/pdf'});await assert.rejects(A.resourcePublish(a,{id:d.id}),/size\/type/);fileMeta.set(d.filePath,{size:1000,contentType:d.contentType});await A.resourcePublish(a,{id:d.id});assert.equal((await A.resourceList(f,{apps:true})).length,1);assert.equal((await A.resourceList(s1,{apps:true})).length,1);await A.resourceHide(a,{id:d.id});assert.equal((await A.resourceList(s1,{apps:true})).length,0);});

test('batch overview combines all sessions and sessionless marks while excluding other years, courses and owners',async()=>{
 const {A,f,data}=setup();
 data.set('ttep_exam_sessions/session2',{...data.get('ttep_exam_sessions/session'),name:'CT2'});
 data.set('ttep_exam_sessions/older',{...data.get('ttep_exam_sessions/session'),academicYear:'2025-26'});
 await A.marksImport(f,input);
 await A.marksImport(f,{...input,sessionId:'session2',title:'CT2'});
 await A.marksImport(f,{...input,sessionId:'',title:'Assignment-1'});
 await A.marksImport(f,{...input,sessionId:'',title:'Assignment-2'});
 await A.marksImport(f,{...input,sessionId:'',academicYear:'2025-26',title:'Assignment-1'});
 const existing=[...data.values()].find(x=>x.title==='CT1'&&x.entries);
 data.set('ttep_marks_sheets/other-owner',{...existing,ownerUid:'other'});
 data.set('ttep_marks_sheets/other-course',{...existing,courseId:'c2'});
 const batch=await A.marksOverview(f,{...scope,sessionId:''});
 assert.equal(batch.students.length,2);assert.equal(batch.sheets.length,4);
 assert.deepEqual([...batch.sheets.map(s=>s.title)],['Assignment-1','Assignment-2','CT1','CT2']);
 assert.equal((await A.marksOverview(f,{...scope,sessionId:'',academicYear:'2025-26'})).sheets.length,1);
 await A.marksVisibility(f,{id:batch.sheets[0].id,published:false});
 assert.equal(data.get('ttep_marks_sheets/'+batch.sheets[0].id).published,false);
 await assert.rejects(A.marksOverview(f,{...scope,courseId:'c2',sessionId:''}),/Invalid course/);
});
test('batch overview includes current roster online results, not other owner/year or out-of-batch students',async()=>{
 const {A,f,data}=setup();const e=data.get('ttep_exams/ex');
 data.set('ttep_exam_sessions/old',{...data.get('ttep_exam_sessions/session'),academicYear:'2025-26'});
 data.set('ttep_exams/old',{...e,sessionId:'old'});
 data.set('ttep_exams/other',{...e,ownerUid:'other'});
 data.set('ttep_results/r',{ownerUid:'f',examId:'ex',studentUid:'s1',score:10,total:15});
 data.set('ttep_results/foreign',{ownerUid:'f',examId:'ex',studentUid:'foreign',score:15,total:15});
 data.set('ttep_results/other',{ownerUid:'other',examId:'ex',studentUid:'s2',score:15,total:15});
 const batch=await A.marksOverview(f,{...scope,sessionId:''});assert.equal(batch.online.length,1);assert.equal(batch.online[0].entries.length,1);assert.equal(batch.online[0].entries[0].score,10);
});

const profileJpeg='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAMAAwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDiKKKK9g8s/9k=';
const oversizedProfileJpeg='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAMAgEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDiKKKK9g8sKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/2Q==';
const profileCall=(api,uid,action,payload={})=>api({auth:{uid},data:{action,payload}});
test('personal profile saves only the signed-in account and does not modify institutional fields',async()=>{
 const {api,data}=setup(),before=data.get('ttep_users/s1');
 assert.equal((await profileCall(api,'s1','myProfile')).updatedAt,0);
 const saved=await profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0,bio:'  Hello  ',qualifications:'BCA',careerGoal:'Engineer',photo:profileJpeg,website:'https://example.test'});
 assert.equal(saved.profile.bio,'Hello');assert.equal(saved.profile.photo,profileJpeg);
 assert.equal((await profileCall(api,'s1','myProfile')).careerGoal,'Engineer');
 assert.equal((await profileCall(api,'s2','myProfile',{uid:'s1'})).bio,'');
 assert.deepEqual(data.get('ttep_users/s1'),before);
 assert.equal(data.has('ttep_personal_profiles/s2'),false);
 const roster=await profileCall(api,'f','list',{kind:'students'});assert.equal(roster.some(x=>'photo' in x||'bio' in x),false);
 const removed=await profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:saved.updatedAt,bio:'Hello',photo:''});assert.equal(removed.profile.photo,'');
});
test('personal profile rejects role escalation, target UID, unsafe links, bad photos and stale writes',async()=>{
 const {api}=setup();for(const bad of [{role:'superadmin'},{uid:'s2'},{departmentId:'mba'},{designation:'Professor'},{bio:'x'.repeat(1501)},{website:'javascript:alert(1)'},{photo:'data:image/svg+xml;base64,abcd'},{photo:'data:image/jpeg;base64,abcd'},{photo:oversizedProfileJpeg},{phone:'not a phone'}])await assert.rejects(profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0,...bad}));
 const saved=await profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0,bio:'first'});
 await assert.rejects(profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0,bio:'stale'}),/changed elsewhere/);
 assert.equal((await profileCall(api,'s1','myProfile')).updatedAt,saved.updatedAt);
});
test('faculty and superadmin have role-specific personal profiles and blocked accounts cannot use them',async()=>{
 const {api,data}=setup();await profileCall(api,'f','saveMyProfile',{expectedUpdatedAt:0,designation:'Assistant Professor',researchInterests:'AI'});assert.equal((await profileCall(api,'f','myProfile')).designation,'Assistant Professor');
 await profileCall(api,'a','saveMyProfile',{expectedUpdatedAt:0,bio:'Administrator'});
 await assert.rejects(profileCall(api,'f','saveMyProfile',{expectedUpdatedAt:0,careerGoal:'Invalid'}));
 data.set('ttep_users/s1',{...data.get('ttep_users/s1'),mustChangePassword:true});await assert.rejects(profileCall(api,'s1','myProfile'),/temporary password/);await assert.rejects(profileCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0}),/temporary password/);
 data.set('ttep_users/s1',{...data.get('ttep_users/s1'),active:false});await assert.rejects(profileCall(api,'s1','myProfile'),/not active/);
});
test('faculty deletion removes personal profile and keeps other profiles',async()=>{
 const {A,a,data}=setup();data.set('ttep_exams/ex',{...data.get('ttep_exams/ex'),endAt:Date.now()-1000});data.set('ttep_personal_profiles/f',{bio:'Faculty'});data.set('ttep_personal_profiles/s1',{bio:'Student'});await A.deleteFaculty(a,{id:'f',confirmation:'faculty@example.test',confirmSharedAuth:true});assert.equal(data.has('ttep_personal_profiles/f'),false);assert.equal(data.has('ttep_personal_profiles/s1'),true);
});

// TTEP 3.0: test the actual callable dispatcher and the mock Firestore writes.
const learnCall=(api,uid,action,payload={})=>api({auth:{uid},data:{action,payload}});
const practiceInput={kind:'practice',mode:'objective',departmentId:'bca',semesterId:'s1',title:'Practice test',topic:'C',prompt:'What is 2 + 2?',options:['1','2','3','4'],correct:3,explanation:'Two plus two is four.',published:true};
const codingInput={...practiceInput,kind:'coding',mode:'code',title:'Write a loop',topic:'Python',prompt:'Print the integers 1 to 5.',starter:'for i in range(1, 6):\n    ',rubric:'Print five integers in ascending order.'};
test('practice catalog is isolated from exam banks, answers are hidden, points cannot be forged or awarded twice',async()=>{
 const {api,data}=setup();data.set('ttep_question_bank/official',{ownerUid:'f',text:'PRIVATE EXAM QUESTION',correct:1});
 const list=await learnCall(api,'s1','learningList',{kind:'practice'});assert.equal(list.challenges.length,250);assert.ok(list.dailyId);assert.ok(list.challenges.every(q=>!('correct' in q)&&!('explanation' in q)));assert.equal(JSON.stringify(list).includes('PRIVATE EXAM QUESTION'),false);
 await assert.rejects(learnCall(api,'s1','learningSubmit',{challengeId:'p-algo-1',selected:null}),/Choose an answer/);
 const bad=await learnCall(api,'s1','learningSubmit',{challengeId:'p-algo-1',selected:0,points:999});assert.equal(bad.status,'retry');assert.equal(bad.points,0);
 const good=await learnCall(api,'s1','learningSubmit',{challengeId:'p-algo-1',selected:2,points:999});assert.equal(good.points,10);assert.equal(good.attempts,2);
 const duplicate=await learnCall(api,'s1','learningSubmit',{challengeId:'p-algo-1',selected:2});assert.equal(duplicate.attempts,2);
 const summary=await learnCall(api,'s1','learningSummary');assert.equal(summary.points,10);assert.equal(summary.completed,1);assert.equal(summary.streak,1);assert.equal(summary.badges.find(b=>b.id==='first').earned,true);
 assert.equal((await learnCall(api,'s2','learningSummary',{studentUid:'s1'})).points,0);assert.equal([...data.keys()].filter(k=>k.startsWith('ttep_learning_attempts/')).length,1);
});
test('faculty practice publication validates scope, hides drafts and prevents foreign or inactive student access',async()=>{
 const {api,data}=setup();await assert.rejects(learnCall(api,'s1','learningCreate',practiceInput),/Access denied/);await assert.rejects(learnCall(api,'f','learningCreate',{...practiceInput,departmentId:'other'}),/Department not assigned/);await assert.rejects(learnCall(api,'f','learningCreate',{...practiceInput,semesterId:'s2'}),/Invalid department or semester/);await assert.rejects(learnCall(api,'f','learningCreate',{...practiceInput,correct:null}),/Select the correct/);
 const {id}=await learnCall(api,'f','learningCreate',{...practiceInput,published:false});let list=await learnCall(api,'s1','learningList',{kind:'practice'});assert.equal(list.challenges.some(q=>q.id===id),false);
 await learnCall(api,'f','learningVisibility',{id,published:true});for(const uid of ['s1','s2'])assert.equal((await learnCall(api,uid,'learningList',{kind:'practice'})).challenges.some(q=>q.id===id),true);
 assert.equal((await learnCall(api,'s3','learningList',{kind:'practice'})).challenges.some(q=>q.id===id),false);await assert.rejects(learnCall(api,'s3','learningSubmit',{challengeId:id,selected:3}),/unavailable/);
 await learnCall(api,'f','learningVisibility',{id,published:false});await assert.rejects(learnCall(api,'s1','learningSubmit',{challengeId:id,selected:3}),/unavailable/);
});
test('learning arena and passport block active exams and unlock after the attempt ends',async()=>{
 const {api,data}=setup();data.set('ttep_exam_attempts/live',{studentUid:'s1',status:'active',deadline:Date.now()+60000});
 for(const [action,payload] of [['learningList',{kind:'practice'}],['learningSubmit',{challengeId:'p-algo-1',selected:2}],['skillPassport',{}]])await assert.rejects(learnCall(api,'s1',action,payload),/active examination/);
 data.set('ttep_exam_attempts/live',{studentUid:'s1',status:'submitted',deadline:Date.now()+60000});assert.equal((await learnCall(api,'s1','learningList',{kind:'practice'})).challenges.length,250);
});
test('coding source is saved as text, faculty reviews own batch, revision and acceptance are versioned',async()=>{
 const {api,data}=setup();const {id}=await learnCall(api,'f','learningCreate',codingInput);const r=await learnCall(api,'s1','learningSubmit',{challengeId:id,code:'throw new Error("this must never run")'});assert.equal(r.status,'submitted');assert.equal(r.points,0);
 const again=await learnCall(api,'s1','learningSubmit',{challengeId:id,code:'different text'});assert.equal(again.code,r.code);assert.equal(again.attempts,1);
 await assert.rejects(learnCall(api,'s2','learningReviews',{challengeId:id}),/Access denied/);const list=await learnCall(api,'f','learningReviews',{challengeId:id});assert.equal(list.length,1);assert.equal(list[0].code,r.code);assert.equal(list[0].studentName,'s1');
 await assert.rejects(learnCall(api,'f','learningReview',{id:list[0].id,decision:'completed',feedback:'Fine',expectedUpdatedAt:0}),/changed/);
 const revision=await learnCall(api,'f','learningReview',{id:list[0].id,decision:'revision',feedback:'Use a loop.',expectedUpdatedAt:list[0].updatedAt});assert.equal(revision.points,0);
 const submitted=await learnCall(api,'s1','learningSubmit',{challengeId:id,code:'for i in range(1,6): print(i)'});assert.equal(submitted.attempts,2);
 const approved=await learnCall(api,'f','learningReview',{id:list[0].id,decision:'completed',feedback:'Meets rubric.',expectedUpdatedAt:submitted.updatedAt});assert.equal(approved.points,20);
 await assert.rejects(learnCall(api,'f','learningReview',{id:list[0].id,decision:'completed',feedback:'Again',expectedUpdatedAt:submitted.updatedAt}),/changed/);
 assert.equal((await learnCall(api,'s1','learningSummary')).points,20);assert.equal((await learnCall(api,'s2','learningSummary')).points,0);assert.equal('code' in (await learnCall(api,'s1','learningSummary')).history[0],false);
});
test('coding review cannot cross department or owner and built-in code quiz is graded server-side',async()=>{
 const {api,data}=setup();const {id}=await learnCall(api,'f','learningCreate',codingInput);await learnCall(api,'s1','learningSubmit',{challengeId:id,code:'print(1)'});
 data.set('ttep_users/f2',{...data.get('ttep_users/f'),uid:'f2',email:'f2@example.test'});await assert.rejects(learnCall(api,'f2','learningReviews',{challengeId:id}),/Not your resource/);
 const r=await learnCall(api,'s2','learningSubmit',{challengeId:'c-py-1',selected:1});assert.equal(r.points,20);assert.equal(r.status,'completed');
 const reviews=await learnCall(api,'f','learningReviews',{challengeId:id});data.set('ttep_users/s1',{...data.get('ttep_users/s1'),departmentId:'mba',semesterId:'s2'});assert.equal((await learnCall(api,'f','learningReviews',{challengeId:id})).length,0);await assert.rejects(learnCall(api,'f','learningReview',{id:reviews[0].id,decision:'completed',feedback:'OK',expectedUpdatedAt:reviews[0].updatedAt}),/unavailable/);
});
test('skill passport is private, combines self-reported profile and server achievements without phone or photo',async()=>{
 const {api,data}=setup();await learnCall(api,'s1','saveMyProfile',{expectedUpdatedAt:0,bio:'Student biography',skills:'C, Python',phone:'1234567890'});await learnCall(api,'s1','learningSubmit',{challengeId:'p-algo-1',selected:2});
 const p=await learnCall(api,'s1','skillPassport',{uid:'s2'});assert.equal(p.name,'s1');assert.equal(p.details.skills,'C, Python');assert.equal(p.summary.points,10);assert.equal('phone' in p.details,false);assert.equal('photo' in p.details,false);assert.equal((await learnCall(api,'s2','skillPassport',{uid:'s1'})).details.skills,'');await assert.rejects(learnCall(api,'f','skillPassport'),/Access denied/);
});
test('faculty insights and institution control centre enforce roles and aggregate only authorized information',async()=>{
 const {api,data}=setup();const {id}=await learnCall(api,'f','learningCreate',practiceInput);await learnCall(api,'s1','learningSubmit',{challengeId:id,selected:3});data.set('ttep_results/r',{ownerUid:'f',studentUid:'s1',examId:'ex',percentage:80,passed:true});data.set('ttep_results/foreign',{ownerUid:'f',studentUid:'foreign',examId:'ex',percentage:0,passed:false});
 const info=await learnCall(api,'f','facultyInsights');assert.equal(info.publishedChallenges,1);assert.equal(info.learningCompletions,1);assert.equal(info.average,80);assert.equal(info.eligible,3);
 await assert.rejects(learnCall(api,'s1','facultyInsights'),/Access denied/);await assert.rejects(learnCall(api,'f','controlCentre'),/Access denied/);const admin=await learnCall(api,'a','controlCentre');assert.equal(admin.stats.learningCompletions,1);assert.equal(admin.stats.students,4);assert.equal(admin.departments.find(x=>x.id==='bca').students,2);assert.equal(JSON.stringify(admin).includes('s1@example.test'),false);assert.equal(admin.departments.find(x=>x.id==='bca').average,null);
 data.set('ttep_exams/ex',{...data.get('ttep_exams/ex'),resultsPublished:true});data.delete('ttep_results/foreign');const released=await learnCall(api,'a','controlCentre');assert.equal(released.departments.find(x=>x.id==='bca').average,80);
});

test('expanded student arenas return all 250 public questions and include faculty-published challenges only for matching batches',async()=>{
 const {api}=setup();
 for(const kind of ['practice','coding']){
  const list=await learnCall(api,'s1','learningList',{kind});assert.equal(list.challenges.length,250);assert.ok(list.challenges.every(q=>!('correct' in q)&&!('explanation' in q)));assert.ok(list.challenges.some(q=>q.id===list.dailyId));
  const {id}=await learnCall(api,'f','learningCreate',{...practiceInput,kind,published:true});
  const target=await learnCall(api,'s1','learningList',{kind});assert.equal(target.challenges.length,251);assert.equal(target.challenges.find(q=>q.id===id).builtin,undefined);
  assert.equal((await learnCall(api,'s3','learningList',{kind})).challenges.some(q=>q.id===id),false);
  await assert.rejects(learnCall(api,'foreign','learningList',{kind}),/institution or semester is inactive/);
  await learnCall(api,'f','learningVisibility',{id,published:false});assert.equal((await learnCall(api,'s1','learningList',{kind})).challenges.length,250);
 }
 const {id}=await learnCall(api,'f','learningCreate',codingInput);const list=await learnCall(api,'s1','learningList',{kind:'coding'});assert.equal(list.challenges.find(q=>q.id===id).mode,'code');
});
test('new library questions are graded by the server and reward points once',async()=>{
 const {api}=setup();for(const [kind,id,answer,points] of [['practice','lib-practice-001','stdio.h',10],['coding','lib-coding-001','2',20],['coding','lib-coding-241','Book',20]]){
  const q=(await learnCall(api,'s1','learningList',{kind})).challenges.find(q=>q.id===id),selected=q.options.indexOf(answer);assert.notEqual(selected,-1);
  const bad=await learnCall(api,'s1','learningSubmit',{challengeId:id,selected:(selected+1)%4});assert.equal(bad.points,0);assert.equal(bad.status,'retry');
  const good=await learnCall(api,'s1','learningSubmit',{challengeId:id,selected});assert.equal(good.points,points);assert.equal(good.status,'completed');
  assert.equal((await learnCall(api,'s1','learningSubmit',{challengeId:id,selected})).attempts,2);
 }
 assert.equal((await learnCall(api,'s1','learningSummary')).points,50);
});

test('bulk practice import validates all rows, publishes only to target batch and is idempotent',async()=>{
 const {api,data}=setup();const item={...practiceInput,row:2};const second={...practiceInput,row:4,title:'Another practice',prompt:'What is 3 + 1?'};
 const input={kind:'practice',departmentId:'bca',semesterId:'s1',published:true,items:[item,second]};
 const imported=await learnCall(api,'f','learningBulkImport',input);assert.equal(imported.count,2);assert.equal(imported.alreadyImported,false);
 const mine=(await learnCall(api,'f','learningList',{kind:'practice'})).challenges;assert.equal(mine.length,2);
 const list=(await learnCall(api,'s1','learningList',{kind:'practice'})).challenges;assert.equal(list.length,252);assert.ok(list.every(q=>!('correct' in q)));assert.equal((await learnCall(api,'s3','learningList',{kind:'practice'})).challenges.length,250);
 const again=await learnCall(api,'f','learningBulkImport',{...input,items:[second,item]});assert.equal(again.alreadyImported,true);assert.equal((await learnCall(api,'f','learningList',{kind:'practice'})).challenges.length,2);
 assert.equal((await learnCall(api,'s1','learningSubmit',{challengeId:mine[0].id,selected:3})).points,10);
});
test('bulk coding supports objective and code review, draft visibility, role and batch restrictions',async()=>{
 const {api}=setup();const input={kind:'coding',departmentId:'bca',semesterId:'s1',published:false,items:[{...practiceInput,row:2},{...codingInput,row:3}]};
 await assert.rejects(learnCall(api,'s1','learningBulkImport',input),/Access denied/);
 await assert.rejects(learnCall(api,'f','learningBulkImport',{...input,departmentId:'other'}),/Department not assigned/);
 await assert.rejects(learnCall(api,'f','learningBulkImport',{...input,semesterId:'s2'}),/Invalid department or semester/);
 assert.equal((await learnCall(api,'f','learningBulkImport',input)).count,2);
 assert.equal((await learnCall(api,'s1','learningList',{kind:'coding'})).challenges.length,250);
 const mine=(await learnCall(api,'f','learningList',{kind:'coding'})).challenges;assert.equal(mine.length,2);
 for(const q of mine)await learnCall(api,'f','learningVisibility',{id:q.id,published:true});
 const visible=(await learnCall(api,'s1','learningList',{kind:'coding'})).challenges;assert.equal(visible.length,252);
 const q=mine.find(q=>q.mode==='code');assert.equal((await learnCall(api,'s1','learningSubmit',{challengeId:q.id,code:'print(1)'})).status,'submitted');
 assert.equal((await learnCall(api,'f','learningReviews',{challengeId:q.id})).length,1);
});
test('bulk import rejects invalid and duplicate rows without writing any challenges',async()=>{
 const {api,data}=setup();const input={kind:'practice',departmentId:'bca',semesterId:'s1',published:true,items:[{...practiceInput,row:2},{...practiceInput,row:7,title:'Wrong answer',correct:4}]};
 await assert.rejects(learnCall(api,'f','learningBulkImport',input),/Excel row 7/);
 await assert.rejects(learnCall(api,'f','learningBulkImport',{...input,items:[practiceInput,practiceInput]}),/Duplicate question/);
 await assert.rejects(learnCall(api,'f','learningBulkImport',{...input,items:[codingInput]}),/Practice questions must be objective/);
 await assert.rejects(learnCall(api,'f','learningBulkImport',{...input,items:Array(251).fill(practiceInput)}),/250 questions/);
 assert.equal([...data.keys()].filter(k=>k.startsWith('ttep_learning_challenges/')).length,0);
});
test('a full 250-row practice import preserves the built-in library and per-row scoring',async()=>{
 const {api}=setup();const items=Array.from({length:250},(_,i)=>({...practiceInput,row:i+2,title:'Batch question '+(i+1),prompt:'Question '+(i+1)}));const response=await learnCall(api,'f','learningBulkImport',{kind:'practice',departmentId:'bca',semesterId:'s1',published:true,items});assert.equal(response.count,250);const list=(await learnCall(api,'s1','learningList',{kind:'practice'})).challenges;assert.equal(list.length,500);assert.equal(list.filter(q=>q.builtin===true).length,250);assert.equal(list.filter(q=>!q.builtin).length,250);
});
