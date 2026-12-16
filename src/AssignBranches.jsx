import React, { useEffect, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import './assignBranches.css';

// Mount this button only in the Super Admin faculty action column.
// departments: existing department master records, each with id, name, collegeId.
// onSave: calls an authenticated Super Admin backend endpoint, not a client write.
export default function AssignBranches({ faculty, departments = [], onSave, onSaved }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const primary = faculty.departmentId;
  const options = departments.filter(d => d.collegeId === faculty.collegeId && d.active === true && d.id);
  const availableIds = new Set(options.map(d => d.id));
  const start = () => {
    const existing = Array.isArray(faculty.departmentIds) ? faculty.departmentIds : [];
    setSelected([...new Set([primary, ...existing].filter(Boolean))]);
    setError('');
    setOpen(true);
  };
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [open]);
  const close = () => { if (!busy) { dialog.current?.close(); setOpen(false); } };
  const toggle = id => setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const save = async e => {
    e.preventDefault();
    if (busy) return;
    if (!primary || !availableIds.has(primary)) { setError('The primary department is missing from this college. Check the faculty record first.'); return; }
    if (selected.some(id => !availableIds.has(id))) { setError('Remove invalid assignments before saving.'); return; }
    setBusy(true); setError('');
    try {
      await onSave({ facultyId: faculty.uid || faculty.id, departmentIds: selected, expectedPrimary: primary });
      dialog.current?.close(); setOpen(false);
      // Refresh errors must not make a successful assignment appear unsaved.
      try { await onSaved?.(); } catch (refreshError) { console.warn('Refresh faculty list:', refreshError); }
    } catch (err) { setError(err.message || 'Unable to save branch assignments.'); }
    finally { setBusy(false); }
  };
  return <>
    <button type="button" className="secondary ttep-branch-action" onClick={start} title="Assign branches" aria-label={`Assign branches to ${faculty.name || 'faculty'}`}><Layers size={18} aria-hidden="true" /> <span>Assign Branches</span></button>
    {open && <dialog ref={dialog} className="ttep-branch-dialog" onCancel={e => { e.preventDefault(); close(); }}>
      <form onSubmit={save}>
        <header><h2>Assign Branches</h2><button type="button" className="secondary" onClick={close} disabled={busy} aria-label="Close">×</button></header>
        <p><strong>{faculty.name}</strong><br/><small>Select departments within the faculty member's college.</small></p>
        <div className="ttep-branch-options">
          {options.map(d => <label key={d.id} className="ttep-branch-option"><input type="checkbox" checked={selected.includes(d.id)} disabled={busy || d.id === primary} onChange={() => toggle(d.id)}/><span>{d.name || d.id}</span>{d.id === primary && <small>Primary branch</small>}</label>)}
          {selected.filter(id => !availableIds.has(id) && id !== primary).map(id => <label key={id} className="ttep-branch-option"><input type="checkbox" checked disabled={busy} onChange={() => toggle(id)}/><span>Unavailable assignment: {id} (uncheck to remove)</span></label>)}
          {!options.length && <p>No departments available for this college.</p>}
        </div>
        <p>{selected.length} selected</p>
        {error && <p role="alert" className="ttep-branch-error">{error}</p>}
        <footer><button type="button" className="secondary" onClick={close} disabled={busy}>Cancel</button><button type="submit" disabled={busy || !options.length}>{busy ? 'Saving…' : 'Save assignments'}</button></footer>
      </form>
    </dialog>}
  </>;
}

export function assignedDepartmentIds(faculty) {
  if (!faculty) return [];
  return [...new Set([faculty.departmentId, ...(Array.isArray(faculty.departmentIds) ? faculty.departmentIds : [])].filter(Boolean))];
}

export function facultyCanAccessDepartment(faculty, record) {
  return Boolean(faculty?.active === true && faculty.role === 'faculty' && faculty.collegeId && record?.collegeId === faculty.collegeId && assignedDepartmentIds(faculty).includes(record.departmentId));
}
