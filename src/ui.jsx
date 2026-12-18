import React,{useState,useEffect,useCallback,useRef} from 'react';import {api} from './firebase';import {Search,RefreshCw,X,Plus,Pencil,Trash2,Download,BarChart3} from 'lucide-react';
export const fmt=t=>t?new Date(t).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'short'}):'—';export const localTime=t=>{const x=new Date(t);if(!Number.isFinite(x.getTime()))return '';return new Date(x.getTime()-x.getTimezoneOffset()*60000).toISOString().slice(0,16)};
export function useData(action,payload={},enabled=true){
 const key=JSON.stringify(payload), requestKey=JSON.stringify([action,key,enabled]);
 const [state,update]=useState({key:null,data:[],loading:true,error:''});
 const sequence=useRef(0);
 const reload=useCallback(async()=>{
  const token=++sequence.current;
  if(!enabled){update({key:requestKey,data:[],loading:false,error:''});return;}
  update(old=>({key:requestKey,data:old.key===requestKey?old.data:[],loading:true,error:''}));
  try{const data=await api(action,JSON.parse(key));if(token===sequence.current)update({key:requestKey,data,loading:false,error:''});}
  catch(e){if(token===sequence.current)update({key:requestKey,data:[],loading:false,error:e.message||String(e)});}
 },[action,key,enabled,requestKey]);
 useEffect(()=>{reload();return()=>{sequence.current++;};},[reload]);
 const current=state.key===requestKey?state:{data:[],loading:enabled,error:''};
 return {data:enabled?current.data:[],loading:enabled&&current.loading,error:enabled?current.error:'',reload};
}
export const useList=(kind)=>useData('list',{kind});
export function Page({title,subtitle,action,children}){return <section><header className="page-title"><div><h1>{title}</h1><p>{subtitle}</p></div>{action}</header>{children}</section>}
export function Field({label,children,...props}){return <label className="field"><span>{label}</span>{children||<input {...props}/>}</label>}
export function Select({label,options,value,onChange,placeholder='Select...',required=false,disabled=false}){return <Field label={label}><select value={value??''} onChange={e=>onChange(e.target.value)} required={required} disabled={disabled}><option value="">{placeholder}</option>{options.map(x=><option key={x.id??x.value} value={x.id??x.value}>{x.name??x.label}</option>)}</select></Field>}
export function Check({label,checked,onChange,disabled=false}){return <label className="check"><input type="checkbox" checked={!!checked} disabled={disabled} onChange={e=>onChange(e.target.checked)}/>{label}</label>}
export function Modal({title,onClose,children}){return <div className="overlay" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><section className="modal" role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button className="icon" onClick={onClose} aria-label="Close"><X/></button></header>{children}</section></div>}
export function ErrorText({error}){return error?<div className="error" role="alert">{error}</div>:null;}
export function useMutation(){const [busy,setBusy]=useState(false),[error,setError]=useState('');const run=async(fn)=>{setBusy(true);setError('');try{return await fn()}catch(e){setError(e.message||String(e));return null;}finally{setBusy(false)}};return {busy,error,run,setError};}
export function RowAction({kind,...props}){const Icon=kind==='delete'?Trash2:Pencil;const label=kind==='delete'?'Delete':'Edit';return <button {...props} type="button" className={'row-action '+(kind==='delete'?'row-action-delete':'row-action-edit')} title={label} aria-label={label}><Icon size={18} aria-hidden="true"/></button>}
const actionColumn=c=>/^actions?$/i.test(c.label);
export function Table({rows=[],columns,loading,error,empty='No records yet.',reload,onExport,exportDisabled=false}){const [search,S]=useState(''),[page,P]=useState(0);const exporting=useMutation();const filtered=rows.filter(r=>JSON.stringify(r).toLowerCase().includes(search.toLowerCase()));const max=Math.max(0,Math.ceil(filtered.length/12)-1),p=Math.min(page,max);return <div className="panel table-panel"><div className="table-tools"><div className="search"><Search size={17}/><input placeholder="Search records..." value={search} onChange={e=>{S(e.target.value);P(0)}}/></div><span className="muted">{filtered.length} records</span>{reload&&<button className="icon" onClick={reload} title="Refresh"><RefreshCw size={18}/></button>}{onExport&&<button type="button" className="secondary roster-export" disabled={exportDisabled||loading||!!error||exporting.busy||!filtered.length} onClick={()=>exporting.run(()=>onExport(filtered))}><Download size={17}/>{exporting.busy?'Exporting…':`Export Excel (${filtered.length})`}</button>}</div><ErrorText error={error||exporting.error}/><div className="table-scroll"><table><thead><tr>{columns.map(c=><th key={c.label} className={actionColumn(c)?'action-cell':undefined}>{c.label}</th>)}</tr></thead><tbody>{loading?<tr><td colSpan={columns.length}>Loading…</td></tr>:filtered.length===0?<tr><td colSpan={columns.length} className="empty">{empty}</td></tr>:filtered.slice(p*12,p*12+12).map((r,i)=><tr key={r.id||r.uid||i}>{columns.map(c=><td key={c.label} className={actionColumn(c)?'action-cell':undefined}>{c.render?c.render(r):r[c.key]??'—'}</td>)}</tr>)}</tbody></table></div><div className="pagination"><button className="secondary" disabled={p===0} onClick={()=>P(p-1)}>Previous</button><span>Page {p+1} of {max+1}</span><button className="secondary" disabled={p===max} onClick={()=>P(p+1)}>Next</button></div></div>}
export function Status({value}){return <span className={'status '+(['active','published','submitted','Passed','Live'].includes(value)?'good':['inactive','Failed','flagged'].includes(value)?'bad':'')}>{value}</span>}
export const AddButton=({onClick,children})=><button onClick={onClick}><Plus size={17}/>{children}</button>;
export function Stat({label,value,icon:Icon=BarChart3}){return <div className="stat panel"><span className="stat-icon">{Icon&&<Icon size={22}/>}</span><p>{label}</p><strong>{value}</strong></div>}
export const lookup=(items,key)=>items.find(x=>x.id===key)?.name||'—';
