'use client';
import { useSingleFlight } from '../../../lib/use-single-flight';
import { Users as PageIcon, RotateCcw } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, Archive, ShoppingCart, Pencil, ClipboardList, FileSpreadsheet } from 'lucide-react';
import { api, errMsg, fmtMoney } from '../../../lib/api';
import { invalidateCache } from '../../../lib/cache';
import DataTable from '../../../components/data-table';
import ConfirmDialog from '../../../components/confirm-dialog';
import ClientStatementDialog from '../../../components/client-statement-dialog';
import Field from '../../../components/form-field';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Textarea } from '../../../components/ui/textarea';
import { Badge } from '../../../components/ui/badge';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';

const SORTS: Record<string, { sortBy: string; sortDir: string }> = {
  newest: { sortBy: 'createdAt', sortDir: 'desc' },
  oldest: { sortBy: 'createdAt', sortDir: 'asc' },
  remainingHigh: { sortBy: 'remaining', sortDir: 'desc' },
  nameAz: { sortBy: 'name', sortDir: 'asc' },
};

/**
 * The form shows one address: the first. Returns undefined when it was not touched, so the server leaves every
 * address alone, and otherwise the whole list with only that one changed (or removed).
 */
function editedAddresses(saved: any[], typed: string, label: string) {
  const [first, ...others] = saved;
  const line1 = typed.trim();
  if (line1 === (first?.line1 ?? '').trim()) return undefined;
  const keep = (a: any) => ({ label: a.label, line1: a.line1, city: a.city, isBilling: a.isBilling, isInstallation: a.isInstallation });
  const shown = first ? keep({ ...first, line1 }) : { label, line1, isBilling: true, isInstallation: true };
  return [...(line1 ? [shown] : []), ...others.map(keep)];
}

export default function ClientsPage() {
  const t = useTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [statementTarget, setStatementTarget] = useState<any>(null);
  const [archived, setArchived] = useState(false);
  const [sort, setSort] = useState('newest');

  const openCreate = () => {
    setEditing(null);
    setForm({ name: '', type: 'INDIVIDUAL', tier: 'RETAIL', email: '', phone: '', creditLimit: 0, notes: '', address: '' });
    setOpen(true);
  };

  const openEdit = (row: any) => {
    setEditing(row);
    setForm({
      name: row.name, type: row.type, tier: row.tier, email: row.email ?? '', phone: row.phone ?? '',
      creditLimit: Number(row.creditLimit), notes: row.notes ?? '', taxNumber: row.taxNumber ?? '',
      address: row.addresses?.[0]?.line1 ?? '',
    });
    setOpen(true);
  };

  /**
   * An emptied field means "remove this", so it has to be sent as null.
   *
   * `undefined` is dropped from the JSON body entirely, which leaves Prisma's
   * update with no key for the field and therefore nothing to change — the save
   * reports success while the old value stays exactly where it was.
   */
  const clearable = (value: unknown) => String(value ?? '').trim() || null;

  const [saving, once] = useSingleFlight();
  const save = () => once(async () => {
    try {
      const { address, ...rest } = form;
      const payload = {
        ...rest,
        creditLimit: Number(form.creditLimit) || 0,
        email: clearable(form.email),
        phone: clearable(form.phone),
        notes: clearable(form.notes),
        taxNumber: clearable(form.taxNumber),
        addresses: editedAddresses(editing?.addresses ?? [], address ?? '', t('ui.main')),
      };
      if (editing) await api.patch(`/clients/${editing.id}`, payload);
      else await api.post('/clients', payload);
      toast.success(t('common.saved'));
      setOpen(false);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  });

  /** Archiving is reversible: restoring is the exact inverse of the soft delete. */
  const restore = async (row: any) => {
    try {
      await api.post(`/clients/${row.id}/restore`);
      invalidateCache('clients');
      toast.success(t('common.restored'));
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('clients.title')} subtitle={t('subtitles.clients')} />
      <DataTable
        endpoint="/clients"
        canBatchDelete
        onRowClick={(r) => router.push(`/clients/${r.id}`)}
        archived={archived}
        onArchivedChange={setArchived}
        refreshKey={refreshKey}
        initialSearch={searchParams.get('search') ?? undefined}
        extraParams={SORTS[sort]}
        filters={
          <Select className="w-full sm:w-52" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="newest">{t('clients.sortNewest')}</option>
            <option value="oldest">{t('clients.sortOldest')}</option>
            <option value="remainingHigh">{t('clients.sortRemaining')}</option>
            <option value="nameAz">{t('clients.sortName')}</option>
          </Select>
        }
        toolbar={
          <Button onClick={openCreate}>
            <Plus /> {t('clients.newClient')}
          </Button>
        }
        columns={[
          { key: 'name', label: t('common.name'), mobile: 'primary' },
          { key: 'type', label: t('clients.type'), render: (r) => t(`clients.${r.type}`) },
          { key: 'tier', label: t('clients.tier'), render: (r) => <Badge variant="outline">{t(`clients.${r.tier}`)}</Badge> },
          { key: 'phone', label: t('common.phone') },
          {
            key: 'billedTotal', label: t('clients.balance'), className: 'text-end',
            render: (r) => <span className="tabular-nums font-medium">{fmtMoney(r.billedTotal ?? 0)}</span>,
          },
          {
            key: 'paidTotal', label: t('orders.paid'), className: 'text-end',
            render: (r) => <span className="tabular-nums text-green-600 dark:text-green-400">{fmtMoney(r.paidTotal ?? 0)}</span>,
          },
          {
            key: 'outstandingBalance', label: t('orders.remaining'), className: 'text-end',
            render: (r) => (
              <span className={`tabular-nums ${r.outstandingBalance > 0 ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                {fmtMoney(r.outstandingBalance ?? 0)}
              </span>
            ),
          },
          {
            key: 'actions', label: '',
            render: (r) =>
              archived ? (
                <div className="flex justify-end gap-1">
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-emerald-600 dark:text-emerald-400" title={t('common.restore')} onClick={(e) => { e.stopPropagation(); restore(r); }}>
                    <RotateCcw />
                  </Button>
                </div>
              ) : (
              <div className="flex justify-end gap-1">
                <Button variant="ghost" size="icon" className="h-8 w-8 text-indigo-600 dark:text-indigo-400" title={t('clients.generateStatement')} onClick={(e) => { e.stopPropagation(); setStatementTarget(r); }}>
                  <FileSpreadsheet />
                </Button>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-blue-600 dark:text-blue-400" title={t('clients.viewOrders')} onClick={(e) => { e.stopPropagation(); router.push(`/clients/${r.id}/orders`); }}>
                  <ClipboardList />
                </Button>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-green-600 dark:text-green-400" title={t('clients.createOrder')} onClick={(e) => { e.stopPropagation(); router.push(`/clients/${r.id}/new-order`); }}>
                  <ShoppingCart />
                </Button>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-amber-600 dark:text-amber-400" title={t('common.edit')} onClick={(e) => { e.stopPropagation(); openEdit(r); }}>
                  <Pencil />
                </Button>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-red-600 dark:text-red-400" title={t('common.archive')} onClick={(e) => { e.stopPropagation(); setDeleteTarget(r); }}>
                  <Archive />
                </Button>
              </div>
              ),
          },
        ]}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent wide>
          <DialogHeader>
            <DialogTitle>{editing ? t('clients.editClient') : t('clients.newClient')}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            <Field label={t('common.name')} className="sm:col-span-2">
              <Input placeholder={t('ui.exampleJohnDoeOrAcme')} value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
            </Field>
            <Field label={t('clients.type')}>
              <Select value={form.type ?? 'INDIVIDUAL'} onChange={(e) => setForm({ ...form, type: e.target.value })}>
                <option value="INDIVIDUAL">{t('clients.INDIVIDUAL')}</option>
                <option value="BUSINESS">{t('clients.BUSINESS')}</option>
              </Select>
            </Field>
            <Field label={t('clients.tier')}>
              <Select value={form.tier ?? 'RETAIL'} onChange={(e) => setForm({ ...form, tier: e.target.value })}>
                <option value="RETAIL">{t('clients.RETAIL')}</option>
                <option value="WHOLESALE">{t('clients.WHOLESALE')}</option>
                <option value="INSTALLER">{t('clients.INSTALLER')}</option>
              </Select>
            </Field>
            <Field label={t('common.phone')}>
              <Input dir="ltr" placeholder="e.g. +961 70 123 456" value={form.phone ?? ''} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </Field>
            <Field label={t('common.email')}>
              <Input type="email" dir="ltr" placeholder="e.g. client@example.com" value={form.email ?? ''} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </Field>
            <Field label={t('clients.creditLimit')}>
              <FormattedNumberInput placeholder="0.00" value={form.creditLimit ?? ''} onChange={(e) => setForm({ ...form, creditLimit: e.target.value })} />
            </Field>
            <Field label={t('clients.taxNumber')}>
              <Input placeholder="e.g. 123456-789" value={form.taxNumber ?? ''} onChange={(e) => setForm({ ...form, taxNumber: e.target.value })} />
            </Field>
            <Field label={t('common.address')} className="sm:col-span-2">
              <Input placeholder={t('ui.exampleMainStreetBuilding4b')} value={form.address ?? ''} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </Field>
            <Field label={t('common.notes')} className="sm:col-span-4">
              <Textarea placeholder={t('ui.optionalNotesAboutCreditTerms')} value={form.notes ?? ''} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </Field>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={save} disabled={saving}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        title={t('common.delete')}
        description={t('common.confirmDelete', { name: deleteTarget?.name ?? '' })}
        usagePath={deleteTarget ? `/clients/${deleteTarget.id}/usage` : undefined}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        requireText={t('common.deleteWord')}
        onConfirm={async () => {
          try {
            const { data } = await api.delete(`/clients/${deleteTarget.id}`);
            toast.success(data?.mode === 'PURGED' ? t('common.purgedToast') : t('common.archivedToast'));
            invalidateCache('clients');
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />

      {statementTarget && (
        <ClientStatementDialog
          open={!!statementTarget}
          onOpenChange={(v) => !v && setStatementTarget(null)}
          client={statementTarget}
        />
      )}
    </div>
  );
}
