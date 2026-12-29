'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { api, errMsg, fmtMoney } from '../lib/api';
import { payOnce } from '../lib/pay-once';
import { todayIso } from '../lib/business-day';
import Field from './form-field';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { FormattedNumberInput } from './ui/formatted-number-input';
import { Select } from './ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';

const cents = (n: number) => Math.round(n * 100) / 100;

/** What an invoice still needs: completed refunds are no longer owed. */
export function invoiceOwed(inv: { total: unknown; paidAmount: unknown; refunds?: { status: string; totalAmount: unknown }[] }) {
  const refunded = (inv.refunds ?? []).filter((r) => r.status === 'COMPLETED').reduce((s, r) => s + Number(r.totalAmount), 0);
  return cents(Math.max(0, Number(inv.total) - refunded - Number(inv.paidAmount)));
}

export interface PayValues {
  requestId: string;
  amount: number;
  method: string;
  creditExtra?: number;
  reference?: string;
  paymentDate?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Names what is being paid, so a retry is recorded once. */
  target: string;
  /** Without a client there is nobody to keep store credit for. */
  clientId?: string | null;
  outstanding: number;
  summary?: { total: number; paid: number };
  currency?: string;
  send: (values: PayValues) => Promise<unknown>;
  /** Called after a payment, and after a refusal so the balance shown is current. */
  onDone: () => void;
}

/** The one payment window: shows the client's credit, and asks before keeping an overpayment. */
export default function PayDialog({ open, onClose, title, target, clientId, outstanding, summary, currency, send, onDone }: Props) {
  const t = useTranslations();
  const [form, setForm] = useState<any>({});
  const [credit, setCredit] = useState(0);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm({ amount: outstanding, method: 'CASH', reference: '', paymentDate: todayIso() });
    setAsking(false);
    setCredit(0);
    if (clientId) api.get(`/clients/${clientId}/brief`).then((r) => setCredit(Number(r.data.storeCredit) || 0)).catch(() => {});
    // Filled when the window opens; a reload behind it must not overwrite what was typed.
  }, [open, target]); // eslint-disable-line react-hooks/exhaustive-deps

  const amount = Number(form.amount) || 0;
  const over = cents(amount - outstanding);
  const fromCredit = form.method === 'STORE_CREDIT';
  const problem = fromCredit && (amount > credit + 0.001 || over > 0.001)
    ? t('payments.overCredit')
    : over > 0.001 && !clientId
      ? t('payments.walkInNoCredit')
      : over > 0.001 && outstanding <= 0
        ? t('payments.nothingOwed')
        : '';

  const pay = async (creditExtra?: number) => {
    setBusy(true);
    try {
      await payOnce(target, (requestId) =>
        send({
          requestId,
          amount,
          method: form.method,
          creditExtra,
          reference: form.reference || undefined,
          paymentDate: form.paymentDate || undefined,
        }),
      );
      toast.success(t('common.saved'));
      onClose();
      onDone();
    } catch (e) {
      toast.error(errMsg(e));
      setAsking(false);
      onDone();
    } finally {
      setBusy(false);
    }
  };

  const set = (patch: object) => {
    setAsking(false);
    setForm({ ...form, ...patch });
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="flex flex-wrap justify-between gap-2 rounded-md bg-muted p-3 text-sm">
            {summary && (
              <>
                <span>{t('common.total')}: <b className="tabular-nums">{fmtMoney(summary.total, currency)}</b></span>
                <span>{t('orders.paid')}: <b className="tabular-nums">{fmtMoney(summary.paid, currency)}</b></span>
              </>
            )}
            <span>{t('orders.remaining')}: <b className="tabular-nums">{fmtMoney(outstanding, currency)}</b></span>
            {credit > 0 && <span>{t('clients.storeCredit')}: <b className="tabular-nums">{fmtMoney(credit)}</b></span>}
          </div>
          <Field label={t('common.amount')}>
            <FormattedNumberInput placeholder="0.00" value={form.amount ?? ''} onChange={(e) => set({ amount: e.target.value })} />
          </Field>
          <Field label={t('common.method')}>
            <Select
              value={form.method ?? 'CASH'}
              onChange={(e) =>
                set(e.target.value === 'STORE_CREDIT'
                  ? { method: e.target.value, amount: Math.min(credit, outstanding) }
                  : { method: e.target.value })
              }
            >
              {['CASH', 'WHISH', 'OMT', ...(credit > 0 ? ['STORE_CREDIT'] : [])].map((m) => (
                <option key={m} value={m}>{t(`payments.${m}`)}</option>
              ))}
            </Select>
          </Field>
          <Field label={t('payments.paymentDate')}>
            <Input type="date" value={form.paymentDate ?? ''} onChange={(e) => set({ paymentDate: e.target.value })} />
          </Field>
          <Field label={t('common.reference')}>
            <Input value={form.reference ?? ''} onChange={(e) => set({ reference: e.target.value })} />
          </Field>
          {problem && <p className="text-sm text-destructive">{problem}</p>}
          {asking && (
            <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm font-medium">
              {t('payments.addRestAsCredit', { amount: fmtMoney(over, currency) })}
            </p>
          )}
        </div>
        <DialogFooter>
          {asking ? (
            <>
              {/* No saves nothing: the amount is corrected, or the change is handed back. */}
              <Button variant="outline" onClick={() => setAsking(false)}>{t('payments.noGoBack')}</Button>
              <Button disabled={busy} onClick={() => pay(over)}>{t('payments.yesAddCredit')}</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
              <Button disabled={busy || amount <= 0 || !!problem} onClick={() => (over > 0.001 ? setAsking(true) : pay())}>
                {t('orders.pay')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
