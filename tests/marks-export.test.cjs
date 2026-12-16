const test=require('node:test'),assert=require('node:assert/strict');
test('batch marks export includes all roster students and historical entries, blanks and zero marks, with weighted totals',async()=>{
const {marksRows}=await import('../src/marksExport.js');
const out=marksRows({students:[{id:'a',name:'A',rollNumber:'0000000000001'},{id:'b',name:'B',rollNumber:'0000000000002',section:'A'}],sheets:[{title:'Quiz',subjectCode:'X',published:true,entries:[{uid:'a',score:0,total:10}]},{title:'CT',subjectCode:'X',published:false,entries:[{uid:'a',score:20,total:30},{uid:'c',rollNumber:'0000000000003',name:'C',score:15,total:30}]}]});
assert.equal(out.rows.length,3);assert.deepEqual(out.rows[0],['0000000000001','A','','Current',0,20,20,40,.5]);assert.deepEqual(out.rows[1],['0000000000002','B','A','Current','','','','','']);assert.deepEqual(out.rows[2],['0000000000003','C','','Historical','',15,15,30,.5]);assert.match(out.headers[5],/Draft.*30/);
});
test('manual and online assessments occupy separate columns, variable exam maxima retained',async()=>{
const {marksRows}=await import('../src/marksExport.js');const out=marksRows({students:[{id:'a',name:'A',rollNumber:'01'},{id:'b',name:'B',rollNumber:'02'}],sheets:[{title:'CT-1',total:30,entries:[{uid:'a',score:12,total:30}]}],online:[{title:'CT-1',source:'Online exam',entries:[{uid:'a',score:10,total:20},{uid:'b',score:15,total:25}]}]});
assert.match(out.headers[4],/Uploaded/);assert.match(out.headers[5],/Online exam.*Marks/);assert.match(out.headers[6],/Maximum/);assert.deepEqual(out.rows[0].slice(4),[12,10,20,22,50,.44]);assert.deepEqual(out.rows[1].slice(4),['',15,25,15,25,.6]);
});
