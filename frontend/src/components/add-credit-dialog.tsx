'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { payOnce } from '../lib/pay-once';
import Field from './form-field';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { FormattedNumberInput } from './ui/formatted-number-input';
import { Select } from './ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';

/** Money a client leaves with the store, with no order to pay. It is kept as their credit. */
export default function AddCreditDialog({ open, onClose, clientId, onDone }: {
  open: boolean;
  onClose: () => void;
  clientId: string;
  onDone: () => void;
}) {
  const t = useTranslations();
  const [form, setForm] = useState({ amount: '', method: 'CASH', notes: '' });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) setForm({ amount: '', method: 'CASH', notes: '' });
  }, [open]);

  const amount = Number(form.amount) || 0;

  const save = async () => {
    setBusy(true);
    try {
      await payOnce(`credit:${clientId}:${amount}:${form.method}`, (requestId) =>
        api.post('/payments', {
          requestId,
          direction: 'INCOMING',
          clientId,
          amount,
          method: form.method,
          notes: form.notes || undefined,
        }),
      );
      toast.success(t('common.saved'));
      onClose();
      onDone();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t('clients.addCredit')}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <Field label={t('common.amount')}>
            <FormattedNumberInput placeholder="0.00" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          </Field>
          <Field label={t('common.method')}>
            <Select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value })}>
              {['CASH', 'WHISH', 'OMT'].map((m) => <option key={m} value={m}>{t(`payments.${m}`)}</option>)}
            </Select>
          </Field>
          <Field label={t('common.notes')}>
            <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
          <Button disabled={busy || amount <= 0} onClick={save}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
