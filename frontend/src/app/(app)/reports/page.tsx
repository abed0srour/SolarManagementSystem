'use client';
import { BarChart3 as PageIcon } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useTheme } from 'next-themes';
import { FileDown, FileSpreadsheet } from 'lucide-react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts';
import { api, errMsg, fmtMoney, fmtDate, downloadFile } from '../../../lib/api';
import { toast } from 'sonner';
import DateRangeFilter, { EMPTY_RANGE, DateRangeValue, rangeParams } from '../../../components/date-range-filter';
import { useLocalFirstData } from '../../../lib/use-local-storage-cache';
import { seriesColors, chartInk } from '../../../lib/charts';
import { Button } from '../../../components/ui/button';
import { Badge } from '../../../components/ui/badge';
import { Skeleton } from '../../../components/ui/skeleton';
import { Card, CardContent } from '../../../components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import LoadError, { StaleNotice } from '../../../components/load-error';

function ExportButtons({ report, range }: { report: string; range?: DateRangeValue }) {
  const t = useTranslations();
  // The export has to carry the same range as the table above it, or the file
  // someone downloads to check a figure disagrees with the figure they were
  // checking.
  const qs = (format: string) =>
    new URLSearchParams({ format, ...(range ? rangeParams(range) : {}) }).toString();
  const save = (format: string) =>
    downloadFile(`/reports/${report}/export?${qs(format)}`, `${report}.${format}`).catch((e) => toast.error(errMsg(e)));
  return (
    <div className="no-print flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onClick={() => save('csv')}>
        <FileDown /> {t('common.exportCsv')}
      </Button>
      <Button variant="outline" size="sm" onClick={() => save('xlsx')}>
        <FileSpreadsheet /> {t('common.exportExcel')}
      </Button>
    </div>
  );
}

/**
 * Cache-first report loader — every report on this page goes through here, so
 * a revisited tab paints from localStorage with no skeleton while the fresh
 * figures load behind it. `null` (not `undefined`) on a cold load, to match
 * what the report components already check for.
 */
function useReport(path: string, range?: DateRangeValue) {
  const params = range ? rangeParams(range) : undefined;
  // The range is part of the cache key, or switching period would paint the
  // previous period's figures from cache and leave them there.
  const key = `reports:${path}${params && Object.keys(params).length ? `?${new URLSearchParams(params)}` : ''}`;
  const { data, error, savedAt, validating, refresh } = useLocalFirstData<any>(key, () => api.get(path, { params }).then((r) => r.data));
  return {
    data: data ?? null,
    /** What to show while there are no figures: the skeleton, or why there never will be. */
    pending: error ? <LoadError error={error} onRetry={refresh} /> : <ReportSkeleton />,
    /** Warns that the figures on screen are old because fresh ones could not be fetched. */
    notice: data ? <StaleNotice error={error} savedAt={savedAt} onRetry={refresh} busy={validating} /> : null,
  };
}

/**
 * The period filter, on the reports that have a period.
 *
 * Only two of the seven do. Valuation, receivables, payables, warranty and
 * reorder all answer "what is true right now" — a date range on those would
 * be a control that looks like it does something and does not, which is worse
 * than not offering it. So the picker lives inside the two reports it
 * actually scopes rather than in the page header above all of them.
 */
function ReportPeriod({ range, onChange }: { range: DateRangeValue; onChange: (r: DateRangeValue) => void }) {
  const t = useTranslations();
  return (
    <div className="no-print flex items-center gap-2">
      <span className="text-xs text-muted-foreground">{t('common.date')}</span>
      <DateRangeFilter value={range} onChange={onChange} allLabel={t('dashboard.last30')} />
    </div>
  );
}

function EmptyRow() {
  const t = useTranslations();
  return (
    <TableRow>
      <TableCell colSpan={12} className="py-6 text-center text-muted-foreground">{t('common.noRecords')}</TableCell>
    </TableRow>
  );
}

function ReportSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-8" />
      ))}
    </div>
  );
}

export default function ReportsPage() {
  const t = useTranslations();
  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('reports.title')} subtitle={t('subtitles.reports')} />
      <Tabs defaultValue="profit">
        <TabsList className="w-full sm:w-auto flex flex-wrap h-auto p-1 gap-1">
          <TabsTrigger value="profit">{t('reports.profitByProduct')}</TabsTrigger>
          <TabsTrigger value="valuation">{t('reports.inventoryValuation')}</TabsTrigger>
          <TabsTrigger value="receivables">{t('reports.receivables')}</TabsTrigger>
          <TabsTrigger value="payables">{t('reports.payables')}</TabsTrigger>
          <TabsTrigger value="cashflow">{t('reports.cashFlow')}</TabsTrigger>
          <TabsTrigger value="warranty">{t('reports.warrantyReport')}</TabsTrigger>
          <TabsTrigger value="reorder">{t('reports.reorder')}</TabsTrigger>
        </TabsList>

        <TabsContent value="profit"><ProfitReport /></TabsContent>
        <TabsContent value="valuation"><ValuationReport /></TabsContent>
        <TabsContent value="receivables"><ReceivablesReport /></TabsContent>
        <TabsContent value="payables"><PayablesReport /></TabsContent>
        <TabsContent value="cashflow"><CashFlowReport /></TabsContent>
        <TabsContent value="warranty"><WarrantyReport /></TabsContent>
        <TabsContent value="reorder"><ReorderReport /></TabsContent>
      </Tabs>
    </div>
  );
}

function ProfitReport() {
  const t = useTranslations();
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);
  const { data, pending, notice } = useReport('/reports/profit-by-product', range);
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ReportPeriod range={range} onChange={setRange} />
          <ExportButtons report="profit-by-product" range={range} />
        </div>
        {!data ? pending : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('products.sku')}</TableHead>
              <TableHead>{t('common.product')}</TableHead>
              <TableHead className="text-end">{t('common.quantity')}</TableHead>
              <TableHead className="text-end">{t('dashboard.revenue')}</TableHead>
              <TableHead className="text-end">{t('reports.cost')}</TableHead>
              <TableHead className="text-end">{t('reports.profit')}</TableHead>
              <TableHead className="text-end">{t('reports.margin')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r: any) => (
              <TableRow key={r.sku}>
                <TableCell className="font-mono text-xs">{r.sku}</TableCell>
                <TableCell>{r.name}</TableCell>
                <TableCell className="text-end tabular-nums">{r.qty}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.revenue)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.cost)}</TableCell>
                <TableCell className="text-end tabular-nums font-medium">{fmtMoney(r.profit)}</TableCell>
                <TableCell className="text-end tabular-nums">{r.marginPct}%</TableCell>
              </TableRow>
            ))}
            {data.length === 0 && <EmptyRow />}
          </TableBody>
        </Table>
        )}
      </CardContent>
    </Card>
  );
}

function ValuationReport() {
  const t = useTranslations();
  const { data, pending, notice } = useReport('/reports/inventory-valuation');
  if (!data) return pending;
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-4 text-sm">
            <span>
              {t('reports.costValue')}: <strong className="tabular-nums">{fmtMoney(data.totalCostValue)}</strong>
            </span>
            <span>
              {t('reports.saleValue')}: <strong className="tabular-nums">{fmtMoney(data.totalSaleValue)}</strong>
            </span>
          </div>
          <ExportButtons report="inventory-valuation" />
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('products.sku')}</TableHead>
              <TableHead>{t('common.product')}</TableHead>
              <TableHead>{t('products.category')}</TableHead>
              <TableHead className="text-end">{t('common.quantity')}</TableHead>
              <TableHead className="text-end">{t('reports.costValue')}</TableHead>
              <TableHead className="text-end">{t('reports.saleValue')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((r: any) => (
              <TableRow key={r.sku}>
                <TableCell className="font-mono text-xs">{r.sku}</TableCell>
                <TableCell>{r.name}</TableCell>
                <TableCell>{r.category} / {r.subCategory}</TableCell>
                <TableCell className="text-end tabular-nums">{r.quantity}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.costValue)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.saleValue)}</TableCell>
              </TableRow>
            ))}
            {data.rows.length === 0 && <EmptyRow />}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function ReceivablesReport() {
  const t = useTranslations();
  const { data, pending, notice } = useReport('/reports/receivables');
  if (!data) return pending;
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <ExportButtons report="receivables" />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('invoices.number')}</TableHead>
              <TableHead>{t('common.client')}</TableHead>
              <TableHead>{t('common.dueDate')}</TableHead>
              <TableHead className="text-end">{t('common.total')}</TableHead>
              <TableHead className="text-end">{t('invoices.paid')}</TableHead>
              <TableHead className="text-end">{t('invoices.balance')}</TableHead>
              <TableHead>{t('reports.aging')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r: any) => (
              <TableRow key={r.id}>
                <TableCell className="font-mono text-xs">{r.number}</TableCell>
                <TableCell>{r.client}</TableCell>
                <TableCell>{fmtDate(r.dueDate)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.total)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.paidAmount)}</TableCell>
                <TableCell className="text-end tabular-nums font-medium">{fmtMoney(r.balance)}</TableCell>
                <TableCell>
                  <Badge variant={r.bucket === 'current' ? 'muted' : r.bucket === '90+' ? 'destructive' : 'warning'}>{r.bucket === 'current' ? t('reports.currentBucket') : r.bucket}</Badge>
                </TableCell>
              </TableRow>
            ))}
            {data.length === 0 && <EmptyRow />}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function PayablesReport() {
  const t = useTranslations();
  const { data, pending, notice } = useReport('/reports/payables');
  if (!data) return pending;
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <ExportButtons report="payables" />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('invoices.number')}</TableHead>
              <TableHead>{t('common.supplier')}</TableHead>
              <TableHead>{t('common.date')}</TableHead>
              <TableHead className="text-end">{t('common.total')}</TableHead>
              <TableHead className="text-end">{t('invoices.paid')}</TableHead>
              <TableHead className="text-end">{t('invoices.balance')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r: any) => (
              <TableRow key={r.id}>
                <TableCell className="font-mono text-xs">{r.number}</TableCell>
                <TableCell>{r.supplier}</TableCell>
                <TableCell>{fmtDate(r.date)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.total)}</TableCell>
                <TableCell className="text-end tabular-nums">{fmtMoney(r.paidAmount)}</TableCell>
                <TableCell className="text-end tabular-nums font-medium">{fmtMoney(r.balance)}</TableCell>
              </TableRow>
            ))}
            {data.length === 0 && <EmptyRow />}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function CashFlowReport() {
  const t = useTranslations();
  const { resolvedTheme } = useTheme();
  const mode = resolvedTheme === 'dark' ? 'dark' : 'light';
  const colors = seriesColors[mode];
  const ink = chartInk[mode];
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);
  const { data, pending, notice } = useReport('/reports/cash-flow', range);
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ReportPeriod range={range} onChange={setRange} />
          <ExportButtons report="cash-flow" range={range} />
        </div>
        {!data ? pending : (
        <>
        <div className="flex flex-wrap gap-4 text-sm">
          <span>{t('reports.moneyIn')}: <strong className="tabular-nums">{fmtMoney(data.totalIn)}</strong></span>
          <span>{t('reports.moneyOut')}: <strong className="tabular-nums">{fmtMoney(data.totalOut)}</strong></span>
          <span>{t('reports.net')}: <strong className="tabular-nums">{fmtMoney(data.net)}</strong></span>
        </div>
        <p className="text-xs text-muted-foreground">{t('reports.cashOnly')}</p>
        {data.other?.map((m: any) => (
          <div key={m.method} className="flex flex-wrap gap-4 text-sm text-muted-foreground">
            <span className="font-medium">{t(`payments.${m.method}`)}</span>
            <span>{t('reports.moneyIn')}: <span className="tabular-nums">{fmtMoney(m.in)}</span></span>
            <span>{t('reports.moneyOut')}: <span className="tabular-nums">{fmtMoney(m.out)}</span></span>
          </div>
        ))}
        <div dir="ltr">
          <ResponsiveContainer width="100%" height={280}>
            <BarChart data={data.days} margin={{ top: 6, right: 12, bottom: 0, left: 0 }}>
              <CartesianGrid stroke={ink.grid} vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 11, fill: ink.muted }} stroke={ink.baseline} />
              <YAxis tick={{ fontSize: 11, fill: ink.muted }} stroke={ink.baseline} width={70} />
              <Tooltip formatter={(v: any) => fmtMoney(v)} contentStyle={{ backgroundColor: mode === 'dark' ? '#1a1a19' : '#fcfcfb', border: `1px solid ${ink.grid}`, borderRadius: 8, fontSize: 12 }} cursor={{ fill: ink.grid, opacity: 0.4 }} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="in" name={t('reports.moneyIn')} fill={colors[0]} radius={[4, 4, 0, 0]} maxBarSize={28} />
              <Bar dataKey="out" name={t('reports.moneyOut')} fill={colors[1]} radius={[4, 4, 0, 0]} maxBarSize={28} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        </>
        )}
      </CardContent>
    </Card>
  );
}

function WarrantyReport() {
  const t = useTranslations();
  const { data, pending, notice } = useReport('/reports/warranty');
  if (!data) return pending;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {notice && <div className="md:col-span-2">{notice}</div>}
      <Card>
        <CardContent className="p-4">
          <div className="mb-2 font-medium">{t('common.status')}</div>
          <Table>
            <TableBody>
              {data.byStatus.map((s: any) => (
                <TableRow key={s.status}>
                  <TableCell>{t(`status.${s.status}`)}</TableCell>
                  <TableCell className="text-end tabular-nums">{s.count}</TableCell>
                </TableRow>
              ))}
              {data.byStatus.length === 0 && <EmptyRow />}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="p-4">
          <div className="mb-2 font-medium">{t('common.product')}</div>
          <Table>
            <TableBody>
              {data.byProduct.map((p: any, i: number) => (
                <TableRow key={i}>
                  <TableCell>{p.product?.name ?? '—'}</TableCell>
                  <TableCell className="text-end tabular-nums">{p.count}</TableCell>
                </TableRow>
              ))}
              {data.byProduct.length === 0 && <EmptyRow />}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function ReorderReport() {
  const t = useTranslations();
  const { data, pending, notice } = useReport('/reports/reorder');
  if (!data) return pending;
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {notice}
        <ExportButtons report="reorder" />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('products.sku')}</TableHead>
              <TableHead>{t('common.product')}</TableHead>
              <TableHead className="text-end">{t('products.stock')}</TableHead>
              <TableHead className="text-end">{t('reports.sold90')}</TableHead>
              <TableHead className="text-end">{t('reports.daysOfStock')}</TableHead>
              <TableHead className="text-end">{t('reports.suggestedOrder')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r: any) => (
              <TableRow key={r.sku}>
                <TableCell className="font-mono text-xs">{r.sku}</TableCell>
                <TableCell>{r.name} {r.isLow && <Badge variant="destructive">{t('inventory.low')}</Badge>}</TableCell>
                <TableCell className="text-end tabular-nums">{r.stock}</TableCell>
                <TableCell className="text-end tabular-nums">{r.sold90}</TableCell>
                <TableCell className="text-end tabular-nums">{r.daysOfStock ?? '—'}</TableCell>
                <TableCell className="text-end tabular-nums font-medium">{r.suggestedOrder}</TableCell>
              </TableRow>
            ))}
            {data.length === 0 && <EmptyRow />}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
