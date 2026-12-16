const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const code=fs.readFileSync(require.resolve('../functions/index.js'),'utf8');
const library=vm.runInNewContext(code.slice(code.indexOf('const learningBuiltins = ['),code.indexOf('const learningKind ='))+'\nlearningBuiltins');
test('built-in library has 250 unique questions in each arena and correct answer indexes',()=>{
 assert.equal(library.length,500);assert.equal(new Set(library.map(q=>q.id)).size,500);assert.equal(new Set(library.map(q=>q.prompt)).size,500);
 for(const kind of ['practice','coding']){
  const qs=library.filter(q=>q.kind===kind);assert.equal(qs.length,250);
  for(const topic of ['C','C++','Java','Python','JavaScript','TypeScript','React','Node.js','Express','MongoDB','SQL','DBMS','PHP','MySQLi','HTML & CSS','Data structures & algorithms','MERN'])assert.ok(qs.some(q=>q.topic===topic),`${kind}: ${topic}`);
  for(const q of qs){assert.match(q.id,/^[a-zA-Z0-9_-]+$/);assert.equal(q.mode,'objective');assert.equal(q.builtin,true);assert.equal(q.published,true);assert.equal(q.points,kind==='practice'?10:20);assert.ok(q.prompt.trim()&&q.title.trim()&&q.explanation.trim());assert.equal(q.options.length,4);assert.equal(new Set(q.options).size,4);assert.ok(q.options.every(x=>typeof x==='string'&&x.trim()));assert.ok(Number.isInteger(q.correct)&&q.correct>=0&&q.correct<4);if(q.id.startsWith('lib-'))assert.equal(q.explanation,'Correct answer: '+q.options[q.correct]+'.');}
 }
});
test('all original challenge IDs and correct indices are retained',()=>{
 const expected={'p-algo-1':2,'p-db-1':1,'p-os-1':2,'p-net-1':1,'p-web-1':1,'p-ds-1':1,'p-ml-1':1,'p-oop-1':0,'p-math-1':2,'p-sec-1':2,'c-c-1':0,'c-c-2':2,'c-java-1':1,'c-java-2':1,'c-py-1':1,'c-py-2':1,'c-js-1':1,'c-js-2':1};
 for(const [id,correct] of Object.entries(expected))assert.equal(library.find(q=>q.id===id)?.correct,correct);
});
