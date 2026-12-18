const test = require('node:test');
const assert = require('node:assert/strict');
const mod = import('../src/studentExport.js');
const scope = import('../src/academicScope.js');
const departments=[{id:'bca',name:'BCA'},{id:'mba',name:'MBA'}];
const semesters=[{id:'s1',name:'Semester 1',departmentId:'bca'}];
const colleges=[{id:'c',name:'College'}];
const students=Array.from({length:30},(_,i)=>({id:String(i),rollNumber:String(i).padStart(13,'0'),name:`Student ${i}`,collegeId:'c',departmentId:i<25?'bca':'mba',semesterId:'s1',section:i===0?'B':'A',email:`s${i}@example.com`,active:true,password:'private',privateBio:'private'}));
test('faculty export contains all batch matches beyond first page, preserves roll number strings and excludes private fields',async()=>{
 const {studentExportRows,studentExportHeaders}=await mod,{studentsForScope}=await scope;
 const filtered=studentsForScope(students,{departmentId:'bca',semesterId:'s1'},[]).filter(x=>x.section==='A');
 const rows=studentExportRows(filtered,{departments,semesters});
 assert.equal(rows.length,24);assert.equal(rows[0][0],'0000000000001');assert.equal(rows.at(-1)[0],'0000000000024');assert.equal(rows[0].length,studentExportHeaders.length);assert.equal(rows[0][2],'BCA');assert.ok(!JSON.stringify(rows).includes('private'));
});
test('admin export inserts college, retains official statuses and handles missing lookup safely',async()=>{
 const {studentExportRows,studentExportHeaders}=await mod;
 const rows=studentExportRows([{...students[0],active:false,deletionPending:true},{...students[1],active:false,semesterId:'old'}],{departments,semesters,colleges});
 assert.equal(rows[0].length,studentExportHeaders.length+1);assert.equal(rows[0][2],'College');assert.equal(rows[0].at(-1),'Deletion pending');assert.equal(rows[1].at(-1),'Inactive');assert.equal(rows[1][4],'Unavailable (old)');
});
test('ExcelJS workbook retains all exported rows and leading zero roll numbers',async t=>{
 let ExcelJS;try{ExcelJS=(await import('exceljs')).default;}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'){t.skip('Install dependencies with npm ci');return;}throw e;}
 const {studentExportRows,studentExportHeaders}=await mod;
 const {exportExcel}=await import('../src/export.js');
 const oldDocument=global.document, oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;let blob,clicked=false;
 try{global.document={createElement:()=>({click(){clicked=true;}})};URL.createObjectURL=v=>{blob=v;return 'blob:test';};URL.revokeObjectURL=()=>{};
 await exportExcel('Roster',studentExportHeaders,studentExportRows(students,{departments,semesters}));
 assert.ok(clicked);const wb=new ExcelJS.Workbook();await wb.xlsx.load(await blob.arrayBuffer());const ws=wb.worksheets[0];assert.equal(ws.rowCount,31);assert.equal(ws.getCell('A2').value,'0000000000000');assert.equal(ws.getCell('A31').value,'0000000000029');assert.equal(ws.getCell('C2').value,'BCA');
 }finally{global.document=oldDocument;URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;}
});
