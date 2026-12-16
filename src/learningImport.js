// Shared template contract. No code or formula from a workbook is evaluated.
export const MAX_LEARNING_ROWS=250;
const practice=['title','topic','question','a','b','c','d','answer','getQuesDesc'];
export const learningHeaders=kind=>kind==='coding'?['mode',...practice,'starter','rubric']:[...practice];
export const learningTemplateName=kind=>kind==='coding'?'TTEP-Coding-Arena-Template.xlsx':'TTEP-Practice-Arena-Template.xlsx';
const required=(v,label,max,optional=false)=>{if(!v&&!optional)throw Error(label+' is required.');if(v.length>max)throw Error(label+' exceeds '+max+' characters.');return v;};
const cellText=v=>{
 if(v==null)return '';
 if(typeof v==='string'||(typeof v==='number'&&Number.isFinite(v))||typeof v==='boolean')return String(v).trim();
 if(v&&Array.isArray(v.richText))return v.richText.map(t=>String(t.text??'')).join('').trim();
 throw Error('Use plain text or numeric cells, not formulas, links or dates.');
};
export function parseLearningRows(kind,header,rows){
 if(!['practice','coding'].includes(kind))throw Error('Invalid arena.');
 const expected=learningHeaders(kind),headers=header.map(v=>cellText(v).toLowerCase());
 if(headers.length!==expected.length||headers.some((h,i)=>h!==expected[i].toLowerCase()))throw Error('Incorrect column headers. Download the '+kind+' template and keep its first row unchanged.');
 const items=[],seen=new Set();
 for(const {row,values} of rows){
  try{
   const cells=values.map(cellText);if(!cells.some(Boolean))continue;
   if(cells.slice(expected.length).some(Boolean))throw Error('Unexpected extra columns. Use the template.');
   if(items.length>=MAX_LEARNING_ROWS)throw Error('Maximum 250 questions per file.');
   const d=Object.fromEntries(expected.map((h,i)=>[h,cells[i]??'']));
   const mode=kind==='coding'?d.mode.toLowerCase():'objective';
   if(!['objective','code'].includes(mode))throw Error('Mode must be objective or code.');
   const value={mode,title:required(d.title,'Title',120),topic:required(d.topic,'Topic',80),prompt:required(d.question,'Question',6000)};
   if(mode==='objective'){
    value.options=['a','b','c','d'].map(k=>required(d[k],'Option '+k.toUpperCase(),500));
    if(new Set(value.options).size!==4)throw Error('Options must be distinct.');
    if(!/^[0-3]$/.test(d.answer))throw Error('Answer must be 0, 1, 2 or 3 (A, B, C, D).');
    value.correct=Number(d.answer);value.explanation=required(d.getQuesDesc,'Explanation',1500,true);
    if(d.starter||d.rubric)throw Error('Leave starter and rubric blank for objective questions.');
   }else{
    if(['a','b','c','d','answer','getQuesDesc'].some(k=>d[k]))throw Error('Leave options, answer and explanation blank for code writing.');
    value.starter=required(d.starter,'Starter code',6000,true);value.rubric=required(d.rubric,'Review rubric',2000);
   }
   const key=JSON.stringify(value);if(seen.has(key))throw Error('Duplicate question in this file.');seen.add(key);
   items.push({row,...value});
  }catch(e){throw Error('Excel row '+row+': '+e.message);}
 }
 if(!items.length)throw Error('No questions found. Fill the Questions sheet first.');
 if(new TextEncoder().encode(JSON.stringify(items)).length>3000000)throw Error('Import content is too large. Split the workbook.');
 return items;
}
export async function readLearningWorkbook(file,kind){
 if(!file||!file.name.toLowerCase().endsWith('.xlsx'))throw Error('Choose an .xlsx file.');
 if(file.size>5*1024*1024)throw Error('Maximum Excel file size is 5 MB.');
 const {default:ExcelJS}=await import('exceljs');const wb=new ExcelJS.Workbook();await wb.xlsx.load(await file.arrayBuffer());
 const sheet=wb.worksheets[0];if(!sheet||sheet.name!=='Questions')throw Error('The first worksheet must be named Questions. Use the supplied template.');
 const width=learningHeaders(kind).length;
 const readRow=r=>Array.from({length:Math.max(width,r.cellCount)},(_,i)=>r.getCell(i+1).value);
 const header=readRow(sheet.getRow(1));const rows=[];
 sheet.eachRow((r,i)=>{if(i>1){if(rows.length>=MAX_LEARNING_ROWS+1)throw Error('Maximum 250 non-empty question rows per file.');rows.push({row:i,values:readRow(r)});}});
 return parseLearningRows(kind,header,rows);
}
