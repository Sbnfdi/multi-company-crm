import { useCallback, useEffect, useState } from 'react';
import { alertDialog, confirmDialog, promptDialog } from './ConfirmDialog.jsx';

// Duplicate-company cleanup (owner only). Renders nothing when the owner
// has no duplicates and no archived copies, so the Company view stays
// clean for everyone else. Archiving is offered only for an empty copy
// and never deletes records; a copy with records can only be renamed.
const TABLE_LABELS = {
  contacts: 'contacts', invoices: 'invoices', quotes: 'quotes', payments: 'payments',
  products: 'products', opportunities: 'opportunities', expenses: 'expenses',
  employees: 'employees', contracts: 'contracts', projects: 'projects',
  helpdesk_tickets: 'tickets', journal_entries: 'journal entries',
  purchase_orders: 'purchase orders', supplier_bills: 'supplier bills',
  storefronts: 'storefronts', documents: 'documents',
};
const label = table => TABLE_LABELS[table] || table.replace(/_/g, ' ');
const summary = company => {
  const parts = Object.entries(company.counts || {}).map(([t, n]) => `${n} ${label(t)}`);
  if (company.otherMembers) parts.push(`${company.otherMembers} other member${company.otherMembers === 1 ? '' : 's'}`);
  if (company.pendingInvitations) parts.push(`${company.pendingInvitations} pending invitation${company.pendingInvitations === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'No records — empty workspace';
};

export default function CompanyDedupe({ req, user, workspaces, onChanged }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const ownsAny = (workspaces || []).some(w => w.role === 'owner') || user?.role === 'owner';

  const load = useCallback(() => {
    if (!ownsAny) return;
    req('/api/workspaces/duplicates').then(setData).catch(() => setData(null));
  }, [req, ownsAny]);
  useEffect(load, [load]);

  if (!ownsAny || !data || (!data.groups?.length && !data.archived?.length)) return null;

  async function resolve(keep, duplicate, action, newName) {
    setBusy(duplicate.id + action);
    try {
      await req('/api/workspaces/duplicates/resolve', {
        method: 'POST',
        body: JSON.stringify({ keepCompanyId: keep.id, duplicateCompanyId: duplicate.id, action, ...(newName ? { newName } : {}) }),
      });
      load();
      onChanged?.();
    } catch (e) {
      await alertDialog({ title: 'Duplicate not resolved', message: e.message || 'Nothing was changed.' });
      load();
    } finally { setBusy(''); }
  }

  async function archive(keep, duplicate) {
    const ok = await confirmDialog({
      title: `Archive duplicate "${duplicate.name}"?`,
      message: `This empty copy will disappear from your workspace switcher and its invitations will be cancelled. No records are deleted — the workspace stays preserved in your backups. "${keep.name}" remains your company.`,
      confirmLabel: 'Archive duplicate',
      danger: true,
    });
    if (ok) resolve(keep, duplicate, 'archive');
  }

  async function unarchive(company) {
    const ok = await confirmDialog({
      title: `Unarchive "${company.name}"?`,
      message: 'It will reappear in your workspace switcher, Companies and backup, and you will be able to switch into it again.',
      confirmLabel: 'Unarchive',
    });
    if (!ok) return;
    setBusy(company.id + 'unarchive');
    try {
      await req('/api/workspaces/duplicates/unarchive', {
        method: 'POST', body: JSON.stringify({ companyId: company.id }),
      });
      load(); onChanged?.();
    } catch (e) {
      await alertDialog({ title: 'Not unarchived', message: e.message || 'Nothing was changed.' });
      load();
    } finally { setBusy(''); }
  }

  async function rename(keep, duplicate) {
    const newName = await promptDialog({
      title: `Rename duplicate "${duplicate.name}"`,
      message: 'Give this copy a different company name. All of its records stay exactly as they are.',
      placeholder: 'New company name',
      confirmLabel: 'Rename',
    });
    if (newName?.trim()) resolve(keep, duplicate, 'rename', newName.trim());
  }

  return (
    <section className="panel list-panel branch-panel">
      <div className="panel-heading">
        <div>
          <div className="section-overline">DUPLICATE COMPANIES</div>
          <h2>{data.groups?.length ? 'Same name, more than one workspace' : 'Archived workspaces'}</h2>
          <p>Keep one copy. An empty duplicate can be archived (nothing is deleted); a copy with records can be renamed so its data is preserved.</p>
        </div>
      </div>
      {data.groups.map(group => {
        const keep = group.companies[0];
        return (
          <div className="records-table" key={group.nameKey}>
            {group.companies.map((company, index) => (
              <div className="record-row" key={company.id}>
                <span className="org-icon">{company.name.slice(0, 1)}</span>
                <span className="record-main">
                  <b>{company.name}{company.isCurrent ? ' · current workspace' : ''}</b>
                  <small>Created {String(company.createdAt || '').slice(0, 10)} · {summary(company)}</small>
                  {index > 0 && company.blockers?.length > 0 && <small>{company.blockers.join(' ')}</small>}
                </span>
                {index === 0
                  ? <span className="status-pill won">Keep this copy</span>
                  : <>
                      <button className="row-action" disabled={!!busy || !company.canArchive}
                        title={company.canArchive ? '' : (company.blockers || []).join(' ')}
                        onClick={() => archive(keep, company)}>
                        {busy === company.id + 'archive' ? 'Archiving…' : 'Archive empty duplicate'}
                      </button>
                      <button className="row-action" disabled={!!busy} onClick={() => rename(keep, company)}>
                        {busy === company.id + 'rename' ? 'Renaming…' : 'Rename duplicate'}
                      </button>
                    </>}
              </div>
            ))}
          </div>
        );
      })}
      {data.archived?.length > 0 && (
        <div className="records-table">
          {data.archived.map(company => (
            <div className="record-row" key={company.id}>
              <span className="org-icon">{company.name.slice(0, 1)}</span>
              <span className="record-main">
                <b>{company.name}</b>
                <small>Archived {String(company.archivedAt || '').slice(0, 10)} · preserved in backups, hidden from the switcher</small>
              </span>
              <span className="status-pill draft">Archived</span>
              <button className="row-action" disabled={!!busy} onClick={() => unarchive(company)}>
                {busy === company.id + 'unarchive' ? 'Unarchiving…' : 'Unarchive'}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
