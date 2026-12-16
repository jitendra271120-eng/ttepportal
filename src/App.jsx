import React,{useState,useEffect,useCallback} from 'react';import {Routes,Route,NavLink,Link,Navigate,useLocation,useNavigate} from 'react-router-dom';import {onAuthStateChanged,signInWithEmailAndPassword,signOut,sendPasswordResetEmail} from 'firebase/auth';import {doc,onSnapshot} from 'firebase/firestore';import {LayoutDashboard,Building2,Building,Layers,Users,UserRoundCog,BookOpen,CalendarDays,ClipboardList,FileQuestion,FilePlus,Activity,ChartNoAxesCombined,Bell,LogOut,Menu,X,ShieldCheck,GraduationCap,FileText,Sun,Moon,ChevronRight,History} from 'lucide-react';import {auth,db} from './firebase';import {disablePush,autoEnablePush,isAndroid} from './push';import {PushNotifications} from '@capacitor/push-notifications';import {Page,Field,Stat,ErrorText,useList,useData,Status,fmt} from './ui';import {Masters,Users as UserManagement,Logs} from './admin';import {Academics,Students,Questions,Exams,Monitoring,Results,Malpractice} from './faculty';import {StudentExams,StudentResults,ExamRoom} from './student';import {useInbox,Inbox,NotificationPopup,SendNotifications} from './notifications';
import './sidebar.css';
import {FirstPassword,Resources,MarksManager,Performance,EmailAlerts} from './WorkspacePlus';
import {Download,KeyRound} from 'lucide-react';
import ProfilePage,{ProfileAvatar} from './ProfilePage';
import {Arena,Achievements,Passport,ControlCentre,StudentSmartPanel,FacultySmartPanel} from './LearningHub';
import {Code2,Trophy} from 'lucide-react';

const menu={superadmin:[['Overview',[['','Dashboard',LayoutDashboard]]],['Institution',[['colleges','Manage Colleges',Building2],['departments','Manage Departments',Building],['semesters','Manage Semesters',Layers]]],['User management',[['faculty','Manage Faculty',UserRoundCog],['students','Manage Students',Users]]],['General',[['send','Send Notifications',Bell],['logs','Activity Logs',History],['notifications','Inbox',Bell],['profile','My Profile',Users]]]],faculty:[['Overview',[['','Dashboard',LayoutDashboard]]],['Academic workspace',[['courses','My Courses',GraduationCap],['subjects','My Subjects',BookOpen],['sessions','Exam Sessions',CalendarDays],['students','My Students',Users]]],['Examinations',[['questions','Question Bank & Import',FileQuestion],['create','Create Exam',FilePlus],['exams','Manage Exams',ClipboardList],['monitor','Live Monitoring',Activity]]],['Reports',[['attendance','Exam Attendance',Users],['results','Results & Analytics',ChartNoAxesCombined],['malpractice','Malpractice Reports',ShieldCheck]]],['General',[['send','Send Notifications',Bell],['notifications','Inbox',Bell],['profile','My Profile',Users]]]],student:[['Overview',[['','Dashboard',LayoutDashboard]]],['Examinations',[['upcoming','Upcoming Exams',CalendarDays],['available','Available Exams',ClipboardList],['history','Exam History',History]]],['Performance',[['results','My Results & Report Cards',ChartNoAxesCombined]]],['General',[['notifications','Notifications',Bell],['profile','My Profile',Users]]]]};
menu.superadmin.push(['Applications',[['app-releases','App Releases',Download],['email-alerts','Email Alerts',Bell]]]);
menu.faculty.push(['Learning & Careers',[['resources','Academic Posts',BookOpen],['marks','Student Marks',FileText],['performance','Student Performance',ChartNoAxesCombined],['download-app','Download App',Download]]]);
menu.student.push(['Learning & Careers',[['resources','Notes & Opportunities',BookOpen],['performance','My Marks & Performance',ChartNoAxesCombined],['download-app','Download App',Download]]]);
menu.superadmin[0][1].push(['control-centre','Control Centre',Activity]);
menu.faculty.push(['Learning Arena',[['practice','Practice Arena',BookOpen],['coding','Coding Arena',Code2]]]);
menu.student.push(['Learning Arena',[['practice','Practice Arena',BookOpen],['coding','Coding Arena',Code2],['achievements','My Achievements',Trophy],['passport','Skill Passport',GraduationCap]]]);
const roleLabel={superadmin:'Super Admin',faculty:'Faculty',student:'Student'};
function Login() {
  const [email,E]=useState(''),[password,P]=useState(''),[error,Err]=useState(''),[busy,B]=useState(false),[message,M]=useState('');

  return (
    <main className="ttep-login-page">
      <style>{`
        .ttep-login-page {
          min-height: 100vh;
          min-height: 100dvh;
          display: grid;
          place-items: center;
          padding: 24px 18px;
          padding: max(24px, env(safe-area-inset-top)) max(18px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(18px, env(safe-area-inset-left));
          background: radial-gradient(ellipse at 50% 0%, var(--primary-soft, #efedff), transparent 65%), var(--bg, #f5f6fb);
          color: var(--text, #24283e);
        }
        .ttep-login-page .ttep-login-wrap {
          width: min(100%, 420px);
          display: grid;
          gap: 20px;
        }
        .ttep-login-page .ttep-login-panel {
          width: 100%;
          background: var(--panel, #fff);
          border: 1px solid var(--border, #e4e7f1);
          border-radius: 20px;
          padding: 36px 32px 28px;
          box-shadow: 0 16px 52px rgba(25, 30, 65, .08);
        }
        .ttep-login-page .ttep-login-heading {
          display: grid;
          justify-items: center;
          text-align: center;
          gap: 8px;
          margin-bottom: 28px;
        }
        .ttep-login-page .ttep-login-heading img { display: block; margin-bottom: 6px; }
        .ttep-login-page .ttep-login-heading h1 { font-size: 27px; line-height: 1.2; letter-spacing: -.7px; }
        .ttep-login-page .ttep-login-heading p { font-size: 14px; color: var(--muted, #73798e); line-height: 1.5; }
        .ttep-login-page .ttep-login-heading .ttep-login-brand-name {
          font-size: 11px;
          letter-spacing: 1.15px;
          text-transform: uppercase;
          font-weight: 700;
          color: var(--primary, #5147dc);
        }
        .ttep-login-page form { display: grid; gap: 16px; }
        .ttep-login-page .field { gap: 7px; }
        .ttep-login-page .field > span { color: var(--text, #24283e); font-size: 13px; font-weight: 600; }
        .ttep-login-page input { min-height: 48px; font-size: 16px; border-radius: 10px; }
        .ttep-login-page form > button:not(.text-button) { width: 100%; min-height: 48px; border-radius: 10px; margin-top: 4px; }
        .ttep-login-page form > .text-button { justify-self: center; min-height: 40px; padding: 6px 12px; font-size: 13px; }
        .ttep-login-page .ttep-login-note {
          display: flex;
          justify-content: center;
          align-items: center;
          gap: 7px;
          border-top: 1px solid var(--border, #e4e7f1);
          margin-top: 16px;
          padding-top: 18px;
          color: var(--muted, #73798e);
          font-size: 12px;
          text-align: center;
        }
        .ttep-login-page .ttep-login-note svg { flex-shrink: 0; color: var(--primary, #5147dc); }
        .ttep-login-page .ttep-login-footer { text-align: center; font-size: 12px; color: var(--muted, #73798e); }
        @media (max-width: 480px) {
          .ttep-login-page .ttep-login-panel { padding: 28px 22px 22px; border-radius: 16px; }
          .ttep-login-page .ttep-login-heading { margin-bottom: 24px; }
        }
      `}</style>
      <div className="ttep-login-wrap">
        <section className="ttep-login-panel" aria-labelledby="ttep-login-title">
          <header className="ttep-login-heading">
            <img src="/logo.svg" width="58" height="58" alt="TTEP logo" />
            <span className="ttep-login-brand-name">Techtrooper Exam Portal</span>
            <h1 id="ttep-login-title">Welcome to TTEP</h1>
            <p>Sign in using your registered college account.</p>
          </header>
          <form onSubmit={async e=>{e.preventDefault();B(true);Err('');M('');try{await signInWithEmailAndPassword(auth,email.trim(),password)}catch{Err('Unable to sign in. Check your email and password.')}finally{B(false)}}}><ErrorText error={error}/>{message&&<div className="success">{message}</div>}<Field label="Email address" type="email" autoComplete="email" required value={email} onChange={e=>E(e.target.value)}/><Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={e=>P(e.target.value)}/><button disabled={busy}>{busy?'Signing in…':'Sign in'}</button><button type="button" className="text-button" disabled={busy} onClick={async()=>{Err('');M('');if(!email){Err('Enter your registered email first.');return;}try{await sendPasswordResetEmail(auth,email.trim());M('If eligible, a reset email has been requested.')}catch{Err('Could not request reset. Check your email.')}}}>Forgot password?</button></form>
          <div className="ttep-login-note">
            <ShieldCheck size={15} aria-hidden="true" />
            <span>For registered faculty, students and administrators</span>
          </div>
        </section>
        <footer className="ttep-login-footer">TTEP · College Examination Platform</footer>
      </div>
    </main>
  );
}
function AdminDashboard({user}){const c=useList('colleges'),d=useList('departments'),s=useList('semesters'),u=useList('users');return <Page title="Institution Dashboard" subtitle={`Welcome, ${user.name}. Manage institutional records and user access.`}><ErrorText error={c.error||d.error||s.error||u.error}/><div className="stats"><Stat label="Colleges" value={c.data.length} icon={Building2}/><Stat label="Departments" value={d.data.length} icon={Building}/><Stat label="Faculty" value={u.data.filter(x=>x.role==='faculty').length} icon={UserRoundCog}/><Stat label="Students" value={u.data.filter(x=>x.role==='student').length} icon={Users}/></div><div className="dash-grid"><div className="panel"><h2>Institution overview</h2>{d.data.length===0?<p className="muted">Create a college and department to begin.</p>:d.data.map(x=>{const n=u.data.filter(a=>a.role==='student'&&a.departmentId===x.id).length,total=Math.max(1,u.data.filter(a=>a.role==='student').length);return <div key={x.id} className="chart-row"><div><span>{x.name}</span><strong>{n} students</strong></div><div className="progress"><span style={{width:`${n/total*100}%`}}/></div></div>})}</div><div className="panel"><h2>Quick actions</h2>{[['colleges','Add college'],['departments','Add department'],['semesters','Add semester'],['faculty','Register faculty'],['students','Register students']].map(([p,t])=><Link className="quick" key={p} to={'/'+p}>{t}<ChevronRight size={18}/></Link>)}</div></div></Page>}
function FacultyDashboard({user}){const sub=useList('subjects'),ex=useList('exams'),s=useList('students'),c=useList('courses');return <Page title="Faculty Dashboard" subtitle={`Welcome, ${user.name}. Your private academic workspace.`}><ErrorText error={sub.error||ex.error||s.error||c.error}/><div className="stats"><Stat label="My courses" value={c.data.length} icon={GraduationCap}/><Stat label="My subjects" value={sub.data.length} icon={BookOpen}/><Stat label="My exams" value={ex.data.length} icon={ClipboardList}/><Stat label="Eligible students" value={s.data.length} icon={Users}/></div><div className="dash-grid"><div className="panel"><h2>My examinations</h2>{ex.data.length===0?<p className="muted">Create your first course, subject and exam session.</p>:ex.data.slice(0,8).map(x=><div key={x.id} className="quick"><div><strong>{x.title}</strong><small>{fmt(x.startAt)}</small></div><Status value={x.status}/></div>)}</div><div className="panel"><h2>Quick actions</h2>{[['courses','Create course'],['subjects','Create subject'],['sessions','Create session'],['questions','Add or import MCQs'],['exams','Create examination']].map(([p,t])=><Link className="quick" key={p} to={'/'+p}>{t}<ChevronRight size={18}/></Link>)}</div></div></Page>}
function StudentDashboard({user}){const s=useData('studentExams'),r=useData('results');return <Page title="Student Dashboard" subtitle={`Welcome, ${user.name}. Your examination space.`}><ErrorText error={s.error||r.error}/><div className="stats"><Stat label="Assigned exams" value={s.data.length} icon={ClipboardList}/><Stat label="Upcoming" value={s.data.filter(x=>x.startAt>Date.now()).length} icon={CalendarDays}/><Stat label="Completed" value={s.data.filter(x=>x.attemptStatus==='submitted').length} icon={ShieldCheck}/><Stat label="Published results" value={r.data.length} icon={ChartNoAxesCombined}/></div><div className="panel hero"><h2>Ready for your next examination?</h2><p>Check assigned examinations and instructions before starting.</p><Link to="/available" className="button">View available exams</Link></div><div className="panel"><h2>Assigned examinations</h2>{s.data.length===0?<p className="muted">No examinations assigned yet.</p>:s.data.slice(0,8).map(x=><div key={x.id} className="quick"><div><strong>{x.title}</strong><small>{fmt(x.startAt)}</small></div><Status value={x.attemptStatus}/></div>)}</div></Page>}
function Shell({user}){const inbox=useInbox(user),[open,O]=useState(false),[inExam,I]=useState(false),[dark,D]=useState(localStorage.getItem('ttep_theme')==='dark');const [collapsed,setCollapsed]=useState(()=>localStorage.getItem('ttep_sidebar_collapsed')==='true');
useEffect(()=>{localStorage.setItem('ttep_sidebar_collapsed',String(collapsed));},[collapsed]);
const location=useLocation(),nav=useNavigate();const examRoute=user.role==='student'&&location.pathname.startsWith('/exam/');
const personal=useData('myProfile',{},!examRoute);const photo=personal.data?.photo||'';
// Register on the first safe dashboard visit, not during an active exam.
useEffect(()=>{if(!examRoute&&!inExam)autoEnablePush().catch(e=>console.warn('Native push setup:',e.message));},[user.uid,examRoute,inExam]);
// A notification tap opens the inbox unless the exam screen is active.
useEffect(()=>{if(!isAndroid())return;let disposed=false,handle;PushNotifications.addListener('pushNotificationActionPerformed',event=>{if(!disposed&&event.notification?.data?.notificationId&&!window.location.hash.startsWith('#/exam/'))nav('/notifications');}).then(h=>{if(disposed)h.remove();else handle=h;}).catch(e=>console.warn('Notification tap listener:',e.message));return()=>{disposed=true;handle?.remove();};},[nav]);
useEffect(()=>{O(false)},[location.pathname]);useEffect(()=>{document.documentElement.dataset.theme=dark?'dark':'light';localStorage.setItem('ttep_theme',dark?'dark':'light')},[dark]);const logout=async()=>{try{await disablePush()}catch(e){console.warn('Push cleanup failed',e)}await signOut(auth);nav('/');};const unread=inbox.items.filter(x=>!x.read).length;return <>
<div className={'app-shell '+(examRoute?'exam-shell':'ttep-modern-shell'+(collapsed?' sidebar-collapsed':''))}>
  {!examRoute&&<>
    <aside className={'sidebar ttep-sidebar '+(open?'open':'')} aria-label="Main navigation">
      <div className="brand">
        <img src="/logo.svg" width="38" height="38" alt="TTEP"/>
        <div className="ttep-brand-text"><strong>TTEP</strong><small>Exam Portal</small></div>
        <button type="button" className="icon ttep-sidebar-close mobile-only" onClick={()=>O(false)} aria-label="Close navigation"><X size={20}/></button>
      </div>
      <nav className="sidebar-menu" aria-label="Role navigation">
        {menu[user.role].map(([group,items])=><div key={group} className="nav-group">
          <p>{group}</p>
          {items.map(([path,label,Icon])=>{
            const text=({colleges:'Colleges',departments:'Departments',semesters:'Semesters',faculty:'Faculty',students:user.role==='superadmin'?'Students':'My Students',questions:'Question Bank',results:user.role==='student'?'My Results':'Results & Analytics'})[path]||label;
            return <NavLink key={path} end={path===''} to={'/'+path} title={label} aria-label={label} className={({isActive})=>isActive?'nav-item active':'nav-item'}><Icon size={19} aria-hidden="true"/><span>{text}</span></NavLink>;
          })}
        </div>)}
      </nav>
      <div className="ttep-sidebar-footer">
        <NavLink to="/profile" title="My Profile" aria-label="My Profile" className={({isActive})=>'ttep-sidebar-profile'+(isActive?' active':'')}>
          <ProfileAvatar user={user} photo={photo}/>
          <div className="ttep-profile-text"><strong>{user.name}</strong><small>{roleLabel[user.role]}</small></div>
        </NavLink>
        <button type="button" className="logout" onClick={logout} title="Logout" aria-label="Logout"><LogOut size={19}/><span>Logout</span></button>
        <button type="button" className="ttep-sidebar-toggle" onClick={()=>setCollapsed(v=>!v)} title={collapsed?'Expand sidebar':'Collapse sidebar'} aria-label={collapsed?'Expand sidebar':'Collapse sidebar'} aria-expanded={!collapsed}><ChevronRight size={19}/><span>Collapse sidebar</span></button>
      </div>
    </aside>
    {open&&<div className="mobile-backdrop" onClick={()=>O(false)}/>}
  </>}
  <main className="main-content">
    {!examRoute&&<header className="topbar">
      <button type="button" className="icon mobile-only" onClick={()=>O(true)} aria-label="Open navigation" aria-expanded={open}><Menu/></button>
      <button type="button" className="icon ttep-desktop-toggle" onClick={()=>setCollapsed(v=>!v)} title={collapsed?'Expand sidebar':'Collapse sidebar'} aria-label={collapsed?'Expand sidebar':'Collapse sidebar'} aria-expanded={!collapsed}><Menu size={21}/></button>
      <span className="top-role">{roleLabel[user.role]} workspace</span>
      <div className="top-right"><button className="icon" onClick={()=>D(!dark)} title="Toggle theme">{dark?<Sun/>:<Moon/>}</button><Link className="bell-link" to="/notifications" aria-label="Notifications"><Bell size={22}/>{unread>0&&<span>{unread}</span>}</Link><Link to="/profile" className="ttep-top-profile-link" title="My Profile" aria-label="My Profile"><ProfileAvatar user={user} photo={photo}/><div className="top-name"><strong>{user.name}</strong><small>{roleLabel[user.role]}</small></div></Link></div>
    </header>}
    <div className={examRoute?'exam-content':'page-content'}><Routes><Route path="/" element={user.role==='superadmin'?<AdminDashboard user={user}/>:user.role==='faculty'?<><FacultyDashboard user={user}/><FacultySmartPanel/></>:<><StudentDashboard user={user}/><StudentSmartPanel/></>}/>{user.role==='superadmin'&&<>{['colleges','departments','semesters'].map(k=><Route key={k} path={'/'+k} element={<Masters key={k} kind={k}/>}/>)}<Route path="/faculty" element={<UserManagement key="faculty" userRole="faculty"/>}/><Route path="/students" element={<UserManagement key="students" userRole="student"/>}/><Route path="/logs" element={<Logs/>}/></>}{user.role==='faculty'&&<><Route path="/courses" element={<Academics key="courses" kind="courses"/>}/><Route path="/subjects" element={<Academics key="subjects" kind="subjects"/>}/><Route path="/sessions" element={<Academics key="sessions" kind="exam_sessions"/>}/><Route path="/students" element={<Students/>}/><Route path="/questions" element={<Questions/>}/><Route path="/create" element={<Exams key="create" createOnly/>}/><Route path="/exams" element={<Exams key="manage"/>}/><Route path="/monitor" element={<Monitoring/>}/><Route path="/attendance" element={<Monitoring key="attendance" attendance/>}/><Route path="/results" element={<Results/>}/><Route path="/malpractice" element={<Malpractice/>}/></>}{user.role==='student'&&<>{['upcoming','available','history'].map(x=><Route key={x} path={'/'+x} element={<StudentExams mode={x}/>}/>)}<Route path="/results" element={<StudentResults/>}/><Route path="/exam/:id" element={<ExamRoom user={user} setInExam={I}/>}/></>}{user.role!=='student'&&<Route path="/send" element={<SendNotifications user={user}/>}/>}{user.role==='superadmin'&&<><Route path="/app-releases" element={<Resources key="app-releases" user={user} apps/>}/><Route path="/email-alerts" element={<EmailAlerts/>}/></>} {user.role==='faculty'&&<Route path="/marks" element={<MarksManager/>}/>} {user.role!=='superadmin'&&<><Route path="/resources" element={<Resources key="resources" user={user}/>}/><Route path="/performance" element={<Performance user={user}/>}/><Route path="/download-app" element={<Resources key="download-app" user={user} apps/>}/></>}{user.role==='superadmin'&&<Route path="/control-centre" element={<ControlCentre/>}/>} {user.role!=='superadmin'&&<><Route path="/practice" element={<Arena user={user} kind="practice"/>}/><Route path="/coding" element={<Arena user={user} kind="coding"/>}/></>} {user.role==='student'&&<><Route path="/achievements" element={<Achievements/>}/><Route path="/passport" element={<Passport/>}/></>}<Route path="/notifications" element={<Inbox {...inbox}/>}/><Route path="/profile" element={<ProfilePage user={user} source={personal}/>}/><Route path="*" element={<Navigate to="/" replace/>}/></Routes></div></main></div><NotificationPopup items={inbox.items} inExam={inExam||examRoute}/></>}
export default function App(){const [account,A]=useState(undefined),[profile,P]=useState(undefined),[error,E]=useState('');useEffect(()=>onAuthStateChanged(auth,u=>{A(u);P(undefined);E('')}),[]);useEffect(()=>{if(!account)return;return onSnapshot(doc(db,'ttep_users',account.uid),s=>P(s.exists?{...s.data(),uid:account.uid}:null),e=>{E(e.message);P(null)})},[account]);if(account===undefined||account&&profile===undefined)return <div className="center fullscreen"><img src="/logo.svg" width="60"/><p>Loading TTEP…</p></div>;if(!account)return <Login/>;if(!profile||!profile.active||!menu[profile.role])return <div className="center fullscreen"><img src="/logo.svg" width="60"/><h1>Account access unavailable</h1><p>{error||'Your account is not registered or has been deactivated in TTEP. Contact Super Admin.'}</p><button onClick={()=>signOut(auth)}>Sign out</button></div>;if(profile.mustChangePassword===true&&['student','faculty'].includes(profile.role))return <FirstPassword user={profile}/>;return <Shell key={profile.uid} user={profile}/>}