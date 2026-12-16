// One student per row, one marks column per assessment (plus a maximum column
// only when an online exam has different maxima across recorded attempts).
export function marksRows(data){
    const sheets=[...(data.sheets||[]),...(data.online||[])];
    const current=new Set((data.students||[]).map(x=>x.id));
    const people=new Map((data.students||[]).map(x=>[x.id,x]));
    for(const s of sheets)for(const r of s.entries||[])if(!people.has(r.uid))people.set(r.uid,{id:r.uid,name:r.name,rollNumber:r.rollNumber});
    const maps=sheets.map(s=>new Map((s.entries||[]).map(r=>[r.uid,r])));
    const groups=sheets.map(s=>{
        const maxima=[...new Set((s.entries||[]).map(r=>r.total).filter(Number.isFinite))];
        const maximum=maxima.length===1?maxima[0]:s.total;
        const variable=maxima.length>1;
        const label=[s.subjectCode||s.subjectName,s.title,s.sessionName,s.source==='Online exam'?'Online exam':'Uploaded',s.published?'Published':'Draft'].filter(Boolean).join(' | ');
        return {variable,label:variable?label:`${label}${Number.isFinite(maximum)?` / ${maximum}`:''}`};
    });
    const used=new Set();
    const assessmentHeaders=groups.flatMap(g=>g.variable?[g.label+' Marks',g.label+' Maximum']:[g.label]).map(h=>{let unique=h,i=2;while(used.has(unique))unique=`${h} (${i++})`;used.add(unique);return unique;});
    const headers=['Student Roll Number','Name','Section','Roster status',...assessmentHeaders,'Total Obtained','Total Maximum','Percentage'];
    const rows=[...people.values()].sort((a,b)=>String(a.rollNumber).localeCompare(String(b.rollNumber))).map(p=>{
        const values=maps.map(m=>m.get(p.id));
        const total=values.reduce((n,v)=>n+(v?.total||0),0),score=values.reduce((n,v)=>n+(v?.score||0),0);
        return [String(p.rollNumber||''),p.name||'',p.section||'',current.has(p.id)?'Current':'Historical',...values.flatMap((v,i)=>groups[i].variable?(v?[v.score,v.total]:['','']):[v?v.score:'']),total?score:'',total||'',total?score/total:''];
    });
    return {headers,rows};
}
