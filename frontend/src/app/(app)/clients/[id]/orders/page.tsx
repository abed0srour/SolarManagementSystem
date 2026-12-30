'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Banknote, Eye, ShoppingCart } from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate } from '../../../../../lib/api';
import StatusChip from '../../../../../components/status-chip';
import { Button } from '../../../../../components/ui/button';
import { Skeleton } from '../../../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../../../components/ui/table';
import { openOnEnter } from '../../../../../lib/open-on-enter';
import LoadError from '../../../../../components/load-error';
import PayDialog from '../../../../../components/pay-dialog';

export default function ClientOrdersPage() {
  const t = useTranslations();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [client, setClient] = useState<any>(null);
  const [orders, setOrders] = useState<any[] | null>(null);
  const [payFor, setPayFor] = useState<any>(null);

  const [loadError, setLoadError] = useState<unknown>(null);

  const load = useCallback(() => {
    setLoadError(null);
    api.get(`/clients/${params.id}/brief`).then((r) => setClient(r.data)).catch(setLoadError);
    api.get('/sales-orders', { params: { clientId: params.id, pageSize: 200 } })
      .then((r) => setOrders(r.data.items))
      .catch(setLoadError);
  }, [params.id]);
  useEffect(load, [load]);

  const openPay = (order: any) => {
    setPayFor(order);
  };

  // An empty list here would read as a client who owes nothing.
  if (loadError) return <LoadError error={loadError} onRetry={load} />;

  if (!client || orders === null)
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-64" />
      </div>
    );

  const active = orders.filter((o) => o.status !== 'CANCELLED');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-bold">{t('clients.ordersOf', { name: client.name })}</h1>
        <div className="ms-auto">
          <Button onClick={() => router.push(`/clients/${client.id}/new-order`)}>
            <ShoppingCart /> {t('clients.createOrder')}
          </Button>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="rounded-md border bg-card p-3 text-sm">
          <div className="text-muted-foreground">{t('nav.salesOrders')}</div>
          <div className="text-lg font-bold tabular-nums">{orders.length}</div>
        </div>
        <div className="rounded-md border bg-card p-3 text-sm">
          <div className="text-muted-foreground">{t('common.total')}</div>
          <div className="text-lg font-bold tabular-nums">{fmtMoney(active.reduce((s, o) => s + Number(o.total), 0))}</div>
        </div>
        <div className="rounded-md border bg-card p-3 text-sm">
          <div className="text-muted-foreground">{t('orders.paid')}</div>
          <div className="text-lg font-bold tabular-nums text-green-600 dark:text-green-400">{fmtMoney(active.reduce((s, o) => s + Number(o.paidAmount ?? 0), 0))}</div>
        </div>
        <div className="rounded-md border bg-card p-3 text-sm">
          <div className="text-muted-foreground">{t('orders.remaining')}</div>
          <div className="text-lg font-bold tabular-nums text-amber-600 dark:text-amber-400">{fmtMoney(active.reduce((s, o) => s + Number(o.outstanding ?? 0), 0))}</div>
        </div>
      </div>

      {/* Orders */}
      <div className="rounded-lg border bg-card">
        {orders.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">{t('common.noRecords')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">{t('quotations.number')}</TableHead>
                <TableHead className="w-28">{t('common.date')}</TableHead>
                <TableHead className="w-36">{t('common.status')}</TableHead>
                <TableHead className="w-32 text-end">{t('common.total')}</TableHead>
                <TableHead className="w-32 text-end">{t('orders.paid')}</TableHead>
                <TableHead className="w-32 text-end">{t('orders.remaining')}</TableHead>
                <TableHead className="w-32">{t('orders.paymentStatus')}</TableHead>
                <TableHead className="w-24 text-end" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {orders.map((o) => (
                <TableRow key={o.id} className="cursor-pointer" onClick={() => router.push(`/sales-orders/${o.id}`)} {...openOnEnter(() => router.push(`/sales-orders/${o.id}`))}>
                  <TableCell><span className="font-mono text-xs">{o.number}</span></TableCell>
                  <TableCell>{fmtDate(o.orderDate)}</TableCell>
                  <TableCell><StatusChip status={o.status} /></TableCell>
                  <TableCell className="text-end tabular-nums font-medium">{fmtMoney(o.total)}</TableCell>
                  <TableCell className="text-end tabular-nums text-green-600 dark:text-green-400">{fmtMoney(o.paidAmount ?? 0)}</TableCell>
                  <TableCell className="text-end tabular-nums">
                    <span className={Number(o.outstanding) > 0 && o.status !== 'CANCELLED' ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}>
                      {fmtMoney(o.outstanding ?? 0)}
                    </span>
                  </TableCell>
                  <TableCell>{o.status !== 'CANCELLED' && <StatusChip status={o.paymentStatus ?? 'UNPAID'} />}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      {o.status !== 'CANCELLED' && Number(o.outstanding) > 0 && (
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-green-600 dark:text-green-400" title={t('orders.pay')} onClick={(e) => { e.stopPropagation(); openPay(o); }}>
                          <Banknote />
                        </Button>
                      )}
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-blue-600 dark:text-blue-400" title={t('orders.viewOrder')} onClick={(e) => { e.stopPropagation(); router.push(`/sales-orders/${o.id}`); }}>
                        <Eye />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>

      {/* Pay an order */}
      <PayDialog
        open={!!payFor}
        onClose={() => setPayFor(null)}
        title={`${t('orders.pay')} — ${payFor?.number}`}
        target={`order:${payFor?.id}`}
        clientId={client.id}
        outstanding={Number(payFor?.outstanding ?? 0)}
        summary={{ total: Number(payFor?.netTotal ?? payFor?.total ?? 0), paid: Number(payFor?.paidAmount ?? 0) }}
        send={(values) => api.post(`/sales-orders/${payFor.id}/pay`, values)}
        onDone={load}
      />
    </div>
  );
}
