const test=require('node:test'),assert=require('node:assert/strict');
const mod=()=>import('../src/learningImport.js');
const sample=['C increment','C','What is ++x?','0','1','2','3',0,'Prefix increment.'];
test('practice template parser accepts zero answer and numeric options; skips blank rows',async()=>{
 const {learningHeaders,parseLearningRows}=await mod();const out=parseLearningRows('practice',learningHeaders('practice'),[{row:2,values:Array(9).fill(null)},{row:6,values:sample}]);
 assert.equal(out.length,1);assert.equal(out[0].row,6);assert.equal(out[0].correct,0);assert.deepEqual(out[0].options,['0','1','2','3']);
});
test('coding parser supports both modes and preserves multiline code',async()=>{
 const {learningHeaders,parseLearningRows}=await mod();const code=['code','Loop','C','Write a loop','','','','','','','int main(){\n return 0;\n}','Check loop'];const rows=parseLearningRows('coding',learningHeaders('coding'),[{row:2,values:['objective',...sample,'','']},{row:3,values:code}]);assert.equal(rows[0].correct,0);assert.equal(rows[1].mode,'code');assert.equal(rows[1].starter,code[10]);assert.equal(rows[1].rubric,'Check loop');
});
test('parser rejects malformed headers, missing answer, formula, duplicate and excess rows',async()=>{
 const {learningHeaders,parseLearningRows}=await mod(),h=learningHeaders('practice');const run=values=>parseLearningRows('practice',h,[{row:8,values}]);
 assert.throws(()=>parseLearningRows('practice',['question'],[]),/Incorrect column headers/);
 assert.throws(()=>run(sample.map((x,i)=>i===7?'':x)),/Excel row 8.*Answer must/);
 assert.throws(()=>run(sample.map((x,i)=>i===3?{formula:'1+1',result:2}:x)),/not formulas/);
 assert.throws(()=>parseLearningRows('practice',h,[{row:2,values:sample},{row:3,values:sample}]),/Duplicate question/);
 assert.throws(()=>parseLearningRows('practice',h,Array.from({length:251},(_,i)=>({row:i+2,values:[i+' Title',...sample.slice(1)]}))),/Maximum 250/);
});
test('actual Excel templates open in ExcelJS and their separate example rows import correctly',async t=>{
 let ExcelJS;try{ExcelJS=(await import('exceljs')).default;}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'){t.skip('Install project dependencies with npm ci for workbook integration test');return;}throw e;}
 const fs=require('node:fs'),path=require('node:path');const {learningHeaders,learningTemplateName,readLearningWorkbook}=await mod();
 for(const kind of ['practice','coding']){
  const name=learningTemplateName(kind),bytes=fs.readFileSync(path.join(__dirname,'../public/templates',name)),wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);
  assert.deepEqual(wb.worksheets.map(s=>s.name),['Questions','Examples','Instructions']);
  const toFile=bytes=>({name,size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)});
  await assert.rejects(readLearningWorkbook(toFile(bytes),kind),/No questions found/);
  const q=wb.worksheets[0],e=wb.getWorksheet('Examples');for(let i=2;i<=3;i++)for(let j=1;j<=learningHeaders(kind).length;j++)q.getCell(i,j).value=e.getCell(i,j).value;
  const rows=await readLearningWorkbook(toFile(await wb.xlsx.writeBuffer()),kind);assert.equal(rows.length,2);assert.equal(rows[0].mode,'objective');assert.equal(rows[1].mode,kind==='coding'?'code':'objective');
 }
});
