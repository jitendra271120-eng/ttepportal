const crypto=require('node:crypto');
const hash=s=>crypto.createHash('sha256').update(String(s)).digest('hex');
const shuffle=items=>{const a=[...items];for(let i=a.length-1;i>0;i--){const j=crypto.randomInt(i+1);[a[i],a[j]]=[a[j],a[i]];}return a;};
function buildPaper(questions,count,randomQ=true,randomO=true){return (randomQ?shuffle(questions):questions).slice(0,count).map(q=>{const indexed=q.options.map((text,index)=>({text,index}));const options=randomO?shuffle(indexed):indexed;return {id:q.id,text:q.text,options:options.map(o=>o.text),correct:options.findIndex(o=>o.index===q.correct),explanation:q.explanation||''};});}
function evaluate(paper,answers,marks,negative){let correct=0,incorrect=0,unattempted=0;for(const q of paper){const a=answers[q.id];if(a===undefined)unattempted++;else if(a===q.correct)correct++;else incorrect++;}const score=Math.round((correct*marks-incorrect*negative)*100)/100;const total=paper.length*marks;return {score,total,percentage:total?Math.round(score/total*10000)/100:0,correct,incorrect,unattempted};}
const publicQuestion=q=>({id:q.id,text:q.text,options:q.options});
const attemptId=(exam,uid)=>hash(`${exam}:${uid}`);
function allowedStudent(f,s){return s.role==='student'&&s.active&&f.collegeId===s.collegeId&&f.departmentId===s.departmentId;}
module.exports={hash,shuffle,buildPaper,evaluate,publicQuestion,attemptId,allowedStudent};
