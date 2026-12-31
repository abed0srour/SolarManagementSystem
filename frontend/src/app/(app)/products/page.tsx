'use client';
import { parseBulkPrices } from '../../../lib/bulk-price';
import { Package as PageIcon, RotateCcw } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  Plus, History, Upload, Archive, Pencil, FileUp, Eye, Image as ImageIcon,
  Barcode, Warehouse, ShieldCheck, Tag, Sparkles, Check, X, Layers, UsersRound,
  ExternalLink, DollarSign, ArrowRight, GitFork, MoreHorizontal,
} from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate, fmtDateTime } from '../../../lib/api';
import { csvBool, csvNumber, parseCsv } from '../../../lib/csv';
import { invalidateCache } from '../../../lib/cache';
import { cn } from '../../../lib/utils';
import DataTable from '../../../components/data-table';
import ConfirmDialog from '../../../components/confirm-dialog';
import { Button } from '../../../components/ui/button';
import { Badge } from '../../../components/ui/badge';
import { Select } from '../../../components/ui/select';
import { Textarea } from '../../../components/ui/textarea';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';

export default function ProductsPage() {
  const t = useTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [categories, setCategories] = useState<any[]>([]);
  const [historyFor, setHistoryFor] = useState<any>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importCsv, setImportCsv] = useState('');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<any>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkCsv, setBulkCsv] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [archived, setArchived] = useState(false);

  // User preference: toggle thumbnail images in the table
  const [showImages, setShowImages] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const stored = localStorage.getItem('sms_show_product_images');
    return stored !== null ? stored === '1' : true;
  });

  // Selected product for comprehensive info modal
  const [selectedProduct, setSelectedProduct] = useState<any>(null);
  const [serialContainer, setSerialContainer] = useState<any>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);

  useEffect(() => {
    api.get('/categories').then((r) => setCategories(r.data)).catch((e) => toast.error(errMsg(e)));
  }, []);

  const toggleShowImages = () => {
    const next = !showImages;
    setShowImages(next);
    try {
      localStorage.setItem('sms_show_product_images', next ? '1' : '0');
    } catch {}
  };

  const openProductDetails = async (row: any) => {
    setSelectedProduct(row);
    setSerialContainer(null);
    setDetailsLoading(true);
    try {
      // The serial container is its own endpoint and its own concept — the
      // units actually on the shelf, per warehouse, against what each warehouse
      // says it holds. Fetched alongside rather than folded into the product,
      // and allowed to fail on its own: a hiccup reading serials should not
      // take the whole dialog down with it.
      const [{ data }, container] = await Promise.all([
        api.get(`/products/${row.id}`),
        api
          .get(`/inventory/products/${row.id}/serials`)
          .then((r) => r.data)
          .catch(() => null),
      ]);
      setSelectedProduct(data);
      setSerialContainer(container);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setDetailsLoading(false);
    }
  };

  const showHistory = async (row: any) => {
    try {
      const { data } = await api.get(`/products/${row.id}/price-history`);
      setHistory(data);
      setHistoryFor(row);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const importRows = useMemo(() => {
    if (!importCsv.trim()) return [];
    return parseCsv(importCsv).map((r) => ({
      sku: r.sku ?? '',
      name: r.name ?? '',
      brand: r.brand || undefined,
      model: r.model || undefined,
      category: r.category || undefined,
      subCategory: r.subcategory || r.subcat || undefined,
      barcode: r.barcode || undefined,
      notes: r.notes || undefined,
      salePrice: csvNumber(r.saleprice) ?? 0,
      costPrice: csvNumber(r.costprice),
      lowStockThreshold: csvNumber(r.lowstockthreshold),
      warrantyMonths:
        csvNumber(r.warrantyyears) !== undefined
          ? Math.round(csvNumber(r.warrantyyears)! * 12)
          : csvNumber(r.warrantymonths),
      isService: csvBool(r.isservice),
    }));
  }, [importCsv]);

  const runImport = async () => {
    setImporting(true);
    try {
      const { data } = await api.post('/products/import', { rows: importRows });
      setImportResult(data);
      if (data.created > 0) {
        toast.success(t('products.importedCount', { count: data.created }));
        setRefreshKey((k) => k + 1);
      }
      if (data.created === 0 && data.failed > 0) toast.error(t('validation.fixErrors'));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setImporting(false);
    }
  };

  // Shown before anything is saved, so a misread price is seen first.
  const bulkRows = useMemo(() => parseBulkPrices(bulkCsv), [bulkCsv]);

  const runBulk = async () => {
    try {
      const rows = bulkRows.map(({ sku, costPrice, salePrice }) => ({ sku, costPrice, salePrice }));
      const { data } = await api.post('/products/bulk-price', { rows, reason: 'Bulk price import' });
      const updated = data.results.filter((r: any) => r.status === 'updated').length;
      const unchanged = data.results.filter((r: any) => r.status === 'unchanged').length;
      const notFound = data.results.filter((r: any) => r.status === 'not found').length;
      toast.success(t('products.updatedCount', { updated, unchanged, notFound }));
      setBulkOpen(false);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const restore = async (row: any) => {
    try {
      await api.post(`/products/${row.id}/restore`);
      invalidateCache('products');
      toast.success(t('common.restored'));
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  // Total stock on hand for selected product
  const selectedTotalStock = useMemo(() => {
    if (!selectedProduct?.stockLevels) return 0;
    return selectedProduct.stockLevels.reduce((s: number, l: any) => s + Number(l.quantity ?? 0), 0);
  }, [selectedProduct]);

  /** Warehouses actually holding a unit of the selected product. */
  const stockedContainers = useMemo(
    () => ((serialContainer?.containers ?? []) as any[]).filter((c) => c.serials?.length > 0),
    [serialContainer],
  );

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('products.title')} subtitle={t('subtitles.products')} />
      <DataTable
        endpoint="/products"
        canBatchDelete
        archived={archived}
        onArchivedChange={setArchived}
        refreshKey={refreshKey}
        initialSearch={searchParams.get('search') ?? undefined}
        extraParams={categoryFilter ? { categoryId: categoryFilter } : undefined}
        onRowClick={archived ? undefined : (r) => openProductDetails(r)}
        filters={
          <Select className="w-36 sm:w-40" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="">{t('common.all')}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        }
        toolbar={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  className={cn('h-9 w-9 shrink-0', showImages && 'bg-primary/10 border-primary/40 text-primary')}
                  title={t('common.actions')}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={toggleShowImages}>
                  <ImageIcon className="h-4 w-4" />
                  {showImages ? t('products.hideImages') : t('products.showImages')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { setImportOpen(true); setImportCsv(''); setImportResult(null); }}>
                  <FileUp className="h-4 w-4" />
                  {t('products.importProducts')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { setBulkOpen(true); setBulkCsv(''); }}>
                  <Upload className="h-4 w-4" />
                  {t('products.bulkPrices')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button onClick={() => router.push('/products/new')}>
              <Plus /> {t('products.newProduct')}
            </Button>
          </>
        }
        columns={[
          ...(showImages
            ? [
                {
                  key: 'imageUrl',
                  label: t('products.image'),
                  className: 'w-14 text-center',
                  render: (r: any) => (
                    <div className="w-10 h-10 rounded-lg border bg-muted/40 overflow-hidden flex items-center justify-center shrink-0 mx-auto shadow-2xs">
                      {r.imageUrl ? (
                        <img src={r.imageUrl} alt={r.name} className="w-full h-full object-contain p-0.5" />
                      ) : (
                        <ImageIcon className="h-4 w-4 text-muted-foreground/30" />
                      )}
                    </div>
                  ),
                },
              ]
            : []),
          {
            key: 'name',
            label: t('common.name'),
            mobile: 'primary',
            sortable: true,
            render: (r: any) => (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground hover:text-primary transition-colors cursor-pointer">{r.name}</span>
                  {r.isService && <Badge variant="outline" className="text-[10px] py-0 px-1.5 font-normal">{t('ui.service')}</Badge>}
                  {r.isVariant && <Badge variant="outline" className="text-[10px] py-0 px-1.5 bg-muted/40 font-normal">{t('ui.variant')}</Badge>}
                  {r.variants && r.variants.length > 0 && (
                    <Badge variant="outline" className="text-[10px] py-0 px-1.5 bg-primary/5 text-primary border-primary/20 font-semibold gap-1">
                      <Layers className="h-3 w-3" />
                      {t('ui.variants', { v0: r.variants.length })}
                    </Badge>
                  )}
                </div>
                {/* Variant attributes badge breakdown if this product is a variant */}
                {r.variantAttributes && typeof r.variantAttributes === 'object' && Object.keys(r.variantAttributes).length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(r.variantAttributes).map(([k, v]) => (
                      <span key={k} className="text-[10px] bg-muted/60 px-1.5 py-0.5 rounded border text-muted-foreground">
                        {k}: <b className="text-foreground">{String(v)}</b>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ),
          },
          {
            key: 'sku',
            label: t('products.sku'),
            sortable: true,
            render: (r: any) => (
              <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-muted text-muted-foreground">{r.sku}</span>
            ),
          },
          { key: 'brand', label: t('products.brand'), sortable: true },
          { key: 'model', label: t('products.model'), sortable: true },
          { key: 'cat', label: t('products.category'), render: (r: any) => `${r.subCategory?.category?.name ?? ''} / ${r.subCategory?.name ?? ''}` },
          { key: 'costPrice', label: t('products.costPrice'), sortable: true, className: 'text-end', render: (r: any) => <span className="tabular-nums font-mono">{fmtMoney(r.costPrice)}</span> },
          { key: 'salePrice', label: t('products.salePrice'), sortable: true, className: 'text-end', render: (r: any) => <span className="tabular-nums font-mono font-semibold text-primary">{fmtMoney(r.salePrice)}</span> },
          { key: 'priceUpdatedAt', label: t('products.priceAsOf'), sortable: true, render: (r: any) => fmtDate(r.priceUpdatedAt) },
          {
            key: 'actions',
            label: '',
            render: (r: any) =>
              archived ? (
                <div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-emerald-600 dark:text-emerald-400" title={t('common.restore')} onClick={() => restore(r)}>
                    <RotateCcw />
                  </Button>
                </div>
              ) : (
                <div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-primary" title={t('products.viewDetails')} onClick={() => openProductDetails(r)}>
                    <Eye className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-8 w-8" title={t('common.edit')} onClick={() => router.push(`/products/${r.id}/edit`)}>
                    <Pencil />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-8 w-8" title={t('products.priceHistory')} onClick={() => showHistory(r)}>
                    <History />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-red-600 dark:text-red-400" title={t('common.archive')} onClick={() => setDeleteTarget(r)}>
                    <Archive />
                  </Button>
                </div>
              ),
          },
        ]}
      />

      {/* PRODUCT DETAILS MODAL */}
      <Dialog open={!!selectedProduct} onOpenChange={(v) => !v && setSelectedProduct(null)}>
        <DialogContent wide className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-3 pe-6">
              <div className="flex items-center gap-3">
                <div className="w-14 h-14 rounded-xl border bg-muted/30 overflow-hidden flex items-center justify-center shrink-0 shadow-xs">
                  {selectedProduct?.imageUrl ? (
                    <img src={selectedProduct.imageUrl} alt={selectedProduct.name} className="w-full h-full object-contain p-1" />
                  ) : (
                    <ImageIcon className="h-6 w-6 text-muted-foreground/40" />
                  )}
                </div>
                <div>
                  <DialogTitle className="text-lg font-bold">{selectedProduct?.name}</DialogTitle>
                  <div className="flex flex-wrap items-center gap-2 mt-1">
                    <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-muted text-muted-foreground">
                      {selectedProduct?.sku}
                    </span>
                    {selectedProduct?.isService ? (
                      <Badge variant="outline" className="text-[10px] font-normal">{t('ui.service')}</Badge>
                    ) : selectedProduct?.isVariant ? (
                      <Badge variant="outline" className="text-[10px] font-normal bg-primary/10 text-primary">
                        {t('ui.childVariant')}
                      </Badge>
                    ) : (
                      <Badge variant="muted" className="text-[10px] font-normal">
                        {t('ui.stockedProduct')}
                      </Badge>
                    )}
                    {selectedProduct?.variants && selectedProduct.variants.length > 0 && (
                      <Badge variant="outline" className="text-[10px] font-semibold bg-primary/10 text-primary border-primary/30">
                        {t('ui.variantsAvailable', { v0: selectedProduct.variants.length })}
                      </Badge>
                    )}
                    <Badge variant={selectedProduct?.isActive !== false ? 'default' : 'destructive'} className="text-[10px] font-normal">
                      {selectedProduct?.isActive !== false ? t('common.active') : t('common.inactive')}
                    </Badge>
                  </div>
                </div>
              </div>
            </div>
          </DialogHeader>

          {selectedProduct && (
            <div className="space-y-6 pt-2">
              {/* Financial & Stock KPI Banner */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border bg-card p-3.5 space-y-1 shadow-2xs">
                  <span className="text-[11px] font-medium text-muted-foreground">{t('products.salePrice')}</span>
                  <div className="text-base font-bold font-mono text-primary">{fmtMoney(selectedProduct.salePrice)}</div>
                </div>
                <div className="rounded-xl border bg-card p-3.5 space-y-1 shadow-2xs">
                  <span className="text-[11px] font-medium text-muted-foreground">{t('products.costPrice')}</span>
                  <div className="text-base font-bold font-mono text-foreground">{fmtMoney(selectedProduct.costPrice)}</div>
                </div>
                <div className="rounded-xl border bg-card p-3.5 space-y-1 shadow-2xs">
                  <span className="text-[11px] font-medium text-muted-foreground">{t('ui.profitMargin')}</span>
                  <div className="text-base font-bold font-mono text-emerald-600 dark:text-emerald-400">
                    {selectedProduct.salePrice && Number(selectedProduct.salePrice) > 0
                      ? `${Math.round(((Number(selectedProduct.salePrice) - Number(selectedProduct.costPrice || 0)) / Number(selectedProduct.salePrice)) * 100)}%`
                      : '0%'}
                  </div>
                </div>
                <div className="rounded-xl border bg-card p-3.5 space-y-1 shadow-2xs">
                  <span className="text-[11px] font-medium text-muted-foreground">{t('ui.totalInStock')}</span>
                  <div className="text-base font-bold font-mono text-foreground">
                    {selectedProduct.isService ? 'N/A' : selectedTotalStock}
                  </div>
                </div>
              </div>

              {/* Large Image Preview (if provided) */}
              {selectedProduct.imageUrl && (
                <div className="rounded-xl border bg-muted/20 p-4 flex flex-col items-center justify-center">
                  <img
                    src={selectedProduct.imageUrl}
                    alt={selectedProduct.name}
                    className="max-h-64 rounded-lg object-contain shadow-xs"
                  />
                </div>
              )}

              {/*
                Which units are actually on the shelf, by serial.
                Only for products that carry serials — everything else has no
                units at all, and an empty panel would just be noise. When it
                tracks serials and none are in stock the panel still shows, and
                says so: that is a real answer to "what can I sell today".
              */}
              {!selectedProduct.isService && selectedProduct.trackSerials && (
                <div className="rounded-xl border bg-muted/20 p-4 space-y-2.5">
                  <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide border-b pb-1.5 flex items-center gap-1.5">
                    <Barcode className="h-3.5 w-3.5 text-primary" />
                    {t('products.serialsInStock')}
                    <Badge variant="outline" className="ms-auto text-[10px] py-0 px-1.5 font-mono font-semibold">
                      {serialContainer?.totals?.filled ?? 0}
                    </Badge>
                  </h4>
                  {stockedContainers.length === 0 ? (
                    <div className="text-xs text-muted-foreground py-1">{t('products.noSerialsInStock')}</div>
                  ) : (
                    <div className="space-y-3">
                      {stockedContainers.map((c: any) => (
                        <div key={c.warehouseId || 'unassigned'}>
                          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                            <Warehouse className="h-3 w-3" />
                            {c.warehouseName}
                            <span className="font-mono">{c.filled}/{c.capacity}</span>
                            {/* The warehouse says it holds more than it has serials
                                for. Worth saying here — it is the same drift the
                                write-off tool exists to clear. */}
                            {c.missing > 0 && (
                              <span className="text-amber-600 dark:text-amber-400">
                                {t('products.serialsMissing', { count: c.missing })}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1 max-h-40 overflow-y-auto">
                            {c.serials.map((u: any) => (
                              <span
                                key={u.id}
                                className="rounded bg-card border px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                              >
                                {u.serialNumber}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* 1. PRODUCT VARIANTS & ATTRIBUTES MATRIX BREAKDOWN */}
              {((selectedProduct.variants && selectedProduct.variants.length > 0) ||
                (selectedProduct.customAttributes && selectedProduct.customAttributes.length > 0)) && (
                <div className="space-y-4 rounded-xl border bg-primary/5 p-4 border-primary/20 shadow-xs">
                  <div className="flex items-center justify-between">
                    <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide flex items-center gap-2">
                      <Layers className="h-4 w-4 text-primary" />
                      {t('ui.dynamicAttributesVariantsVariants', { v0: selectedProduct.variants?.length ?? 0 })}
                    </h4>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7 gap-1"
                      onClick={() => {
                        setSelectedProduct(null);
                        router.push(`/products/${selectedProduct.id}/edit`);
                      }}
                    >
                      <Pencil className="h-3 w-3" /> {t('products.manageVariants')}
                    </Button>
                  </div>

                  {/* Attribute Definitions Pills */}
                  {selectedProduct.customAttributes && selectedProduct.customAttributes.length > 0 && (
                    <div className="space-y-2">
                      <span className="text-[11px] font-medium text-muted-foreground block">{t('ui.definedDynamicAttributes')}</span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                        {selectedProduct.customAttributes.map((attr: any) => (
                          <div key={attr.id} className="rounded-lg border bg-card p-2.5 space-y-1 text-xs">
                            <div className="flex items-center justify-between">
                              <span className="font-semibold">{attr.name}</span>
                              <Badge variant="outline" className="text-[9px] uppercase py-0 font-mono">
                                {attr.type}
                              </Badge>
                            </div>
                            {attr.permittedValues && Array.isArray(attr.permittedValues) && attr.permittedValues.length > 0 && (
                              <div className="flex flex-wrap gap-1 pt-1">
                                {attr.permittedValues.map((pv: any, pvIdx: number) => (
                                  <span key={pvIdx} className="text-[10px] bg-muted px-1.5 py-0.5 rounded border">
                                    {String(pv)} {attr.unit || ''}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Variants List Table */}
                  {selectedProduct.variants && selectedProduct.variants.length > 0 && (
                    <div className="rounded-lg border bg-card overflow-hidden">
                      <Table>
                        <TableHeader>
                          <TableRow className="text-xs bg-muted/30">
                            <TableHead className="w-32">{t('ui.variantSku')}</TableHead>
                            <TableHead>{t('ui.variantNameAttributes')}</TableHead>
                            <TableHead className="text-end w-24">{t('ui.salePrice')}</TableHead>
                            <TableHead className="text-end w-24">{t('ui.costPrice')}</TableHead>
                            <TableHead className="text-end w-20">{t('ui.inStock')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {selectedProduct.variants.map((v: any) => {
                            const variantStock = v.stockLevels
                              ? v.stockLevels.reduce((sum: number, sl: any) => sum + (sl.quantity || 0), 0)
                              : 0;
                            return (
                              <TableRow key={v.id} className="text-xs">
                                <TableCell className="font-mono font-semibold">{v.sku}</TableCell>
                                <TableCell>
                                  <div className="font-medium text-foreground">{v.name}</div>
                                  {v.variantAttributes && typeof v.variantAttributes === 'object' && (
                                    <div className="flex flex-wrap gap-1 mt-1">
                                      {Object.entries(v.variantAttributes).map(([k, val]) => (
                                        <Badge key={k} variant="outline" className="text-[10px] py-0 px-1 font-normal">
                                          {k}: {String(val)}
                                        </Badge>
                                      ))}
                                    </div>
                                  )}
                                </TableCell>
                                <TableCell className="text-end font-mono font-semibold text-primary">
                                  {fmtMoney(v.salePrice)}
                                </TableCell>
                                <TableCell className="text-end font-mono">
                                  {fmtMoney(v.costPrice)}
                                </TableCell>
                                <TableCell className="text-end font-mono font-bold">
                                  {variantStock}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </div>
              )}

              {/* Product Info Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                <div className="rounded-xl border bg-muted/20 p-4 space-y-2.5">
                  <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide border-b pb-1.5 flex items-center gap-1.5">
                    <Tag className="h-3.5 w-3.5 text-primary" />
                    {t('ui.classificationSpecs')}
                  </h4>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('products.category')}</span>
                    <span className="font-medium text-foreground">
                      {selectedProduct.subCategory?.category?.name ?? '—'} / {selectedProduct.subCategory?.name ?? '—'}
                    </span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('products.brand')}</span>
                    <span className="font-medium text-foreground">{selectedProduct.brand || '—'}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('products.model')}</span>
                    <span className="font-medium text-foreground">{selectedProduct.model || '—'}</span>
                  </div>
                  <div className="flex justify-between py-1">
                    <span className="text-muted-foreground">{t('products.barcode')}</span>
                    <span className="font-mono text-foreground font-medium flex items-center gap-1">
                      {selectedProduct.barcode ? <><Barcode className="h-3.5 w-3.5" /> {selectedProduct.barcode}</> : '—'}
                    </span>
                  </div>
                </div>

                <div className="rounded-xl border bg-muted/20 p-4 space-y-2.5">
                  <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide border-b pb-1.5 flex items-center gap-1.5">
                    <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                    {t('ui.trackingWarranty')}
                  </h4>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('ui.trackSerialsOnPurchase')}</span>
                    <span className="font-medium">{selectedProduct.trackSerials ? t('common.yes') : t('common.no')}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('ui.requireSerialOnSale')}</span>
                    <span className="font-medium">{selectedProduct.requireSerialOnSale ? t('common.yes') : t('common.no')}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-border/50">
                    <span className="text-muted-foreground">{t('ui.productWarranty')}</span>
                    <span className="font-medium">
                      {selectedProduct.warrantyMonths ? t('ui.monthsYrs', { v0: selectedProduct.warrantyMonths, v1: (selectedProduct.warrantyMonths / 12).toFixed(1) }) : t('common.none')}
                    </span>
                  </div>
                  <div className="flex justify-between py-1">
                    <span className="text-muted-foreground">{t('ui.lowStockAlertThreshold')}</span>
                    <span className="font-medium">{t('ui.units', { v0: selectedProduct.lowStockThreshold ?? 5 })}</span>
                  </div>
                </div>
              </div>

              {/* Warehouse Inventory Stock Breakdown */}
              {!selectedProduct.isService && (
                <div className="space-y-2 rounded-xl border bg-muted/20 p-4">
                  <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide flex items-center gap-1.5">
                    <Warehouse className="h-3.5 w-3.5 text-primary" />
                    {t('ui.warehouseStockDistribution')}
                  </h4>
                  {selectedProduct.stockLevels && selectedProduct.stockLevels.length > 0 ? (
                    <div className="rounded-lg border overflow-hidden bg-card">
                      <Table>
                        <TableHeader>
                          <TableRow className="text-xs">
                            <TableHead>{t('common.warehouse')}</TableHead>
                            <TableHead className="text-end">{t('ui.inStock')}</TableHead>
                            <TableHead className="text-end">{t('common.status')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {selectedProduct.stockLevels.map((lvl: any) => (
                            <TableRow key={lvl.id} className="text-xs">
                              <TableCell className="font-medium">{lvl.warehouse?.name ?? t('ui.mainWarehouse')}</TableCell>
                              <TableCell className="text-end font-mono font-bold">{lvl.quantity ?? 0}</TableCell>
                              <TableCell className="text-end">
                                {(lvl.quantity ?? 0) <= (selectedProduct.lowStockThreshold ?? 5) ? (
                                  <Badge variant="destructive" className="text-[10px]">{t('ui.lowStock')}</Badge>
                                ) : (
                                  <Badge variant="default" className="text-[10px]">{t('ui.inStock')}</Badge>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground py-2">{t('ui.noActiveWarehouseStockLevels')}</p>
                  )}
                </div>
              )}

              {/* Technical Specifications (from category definitions) */}
              {selectedProduct.attributes && Object.keys(selectedProduct.attributes).length > 0 && (
                <div className="space-y-2 rounded-xl border bg-muted/20 p-4">
                  <h4 className="font-semibold text-foreground text-xs uppercase tracking-wide flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-primary" />
                    {t('ui.categoryTechnicalSpecifications')}
                  </h4>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {Object.entries(selectedProduct.attributes).map(([k, v]) => (
                      <div key={k} className="rounded-lg border bg-card p-2.5 text-xs">
                        <span className="text-[11px] text-muted-foreground capitalize block truncate">{k}</span>
                        <span className="font-semibold text-foreground font-mono">{String(v)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Notes */}
              {selectedProduct.notes && (
                <div className="rounded-xl border bg-muted/20 p-4 space-y-1 text-xs">
                  <span className="font-semibold text-muted-foreground uppercase text-[11px] tracking-wide block">{t('common.notes')}</span>
                  <p className="text-foreground whitespace-pre-wrap">{selectedProduct.notes}</p>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="flex flex-wrap items-center justify-between gap-2 pt-4 border-t mt-4">
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="text-xs gap-1.5"
                onClick={() => {
                  if (selectedProduct) {
                    const p = selectedProduct;
                    setSelectedProduct(null);
                    showHistory(p);
                  }
                }}
              >
                <History className="h-3.5 w-3.5" />
                {t('ui.priceHistory')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-xs gap-1.5"
                onClick={() => {
                  if (selectedProduct) {
                    router.push(`/product-buyers?search=${encodeURIComponent(selectedProduct.sku)}`);
                  }
                }}
              >
                <UsersRound className="h-3.5 w-3.5" />
                {t('nav.productBuyers')}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                className="text-xs gap-1.5"
                onClick={() => {
                  if (selectedProduct) {
                    router.push(`/products/${selectedProduct.id}/edit`);
                  }
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                {t('common.edit')}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setSelectedProduct(null)}>
                {t('common.close')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Price history */}
      <Dialog open={!!historyFor} onOpenChange={(v) => !v && setHistoryFor(null)}>
        <DialogContent wide>
          <DialogHeader>
            <DialogTitle>
              {t('products.priceHistory')} — {historyFor?.name}
            </DialogTitle>
          </DialogHeader>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('common.date')}</TableHead>
                <TableHead>{t('products.costPrice')} ({t('products.oldToNew')})</TableHead>
                <TableHead>{t('products.salePrice')} ({t('products.oldToNew')})</TableHead>
                <TableHead>{t('products.reason')}</TableHead>
                <TableHead>{t('products.changedBy')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.map((h) => (
                <TableRow key={h.id}>
                  <TableCell className="whitespace-nowrap text-xs">{fmtDateTime(h.createdAt)}</TableCell>
                  <TableCell className="tabular-nums">
                    {h.oldCostPrice != null ? fmtMoney(h.oldCostPrice) : '—'} → {h.newCostPrice != null ? fmtMoney(h.newCostPrice) : '—'}
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {h.oldSalePrice != null ? fmtMoney(h.oldSalePrice) : '—'} → {h.newSalePrice != null ? fmtMoney(h.newSalePrice) : '—'}
                  </TableCell>
                  <TableCell>{h.reason ?? '—'}</TableCell>
                  <TableCell>{h.changedBy?.name ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </DialogContent>
      </Dialog>

      {/* Import products from CSV */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent wide>
          <DialogHeader>
            <DialogTitle>{t('products.importProducts')}</DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('products.importHint')}</p>
            <div className="rounded-md border bg-muted/30 p-3 text-xs">
              <div className="mb-1 font-medium">{t('products.importColumns')}</div>
              <code className="block overflow-x-auto whitespace-pre font-mono" dir="ltr">
                sku,name,brand,model,category,subCategory,salePrice,barcode,lowStockThreshold,warrantyYears,isService,notes
              </code>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => setImportCsv(String(reader.result ?? ''));
                  reader.readAsText(file);
                  e.target.value = '';
                }}
              />
              <Button variant="outline" onClick={() => fileRef.current?.click()}>
                <Upload /> {t('products.chooseFile')}
              </Button>
              {importRows.length > 0 && (
                <span className="text-sm text-muted-foreground">
                  {t('products.rowsDetected', { count: importRows.length })}
                </span>
              )}
            </div>

            <Textarea
              rows={7}
              dir="ltr"
              className="font-mono text-xs"
              placeholder={'sku,name,brand,model,category,subCategory,salePrice\nPAN-550,Longi 550W,Longi,LR5-72,Solar Panels,Monocrystalline,120'}
              value={importCsv}
              onChange={(e) => setImportCsv(e.target.value)}
            />

            {importResult && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-3 text-sm">
                  <span className="text-emerald-600 dark:text-emerald-400">{t('products.imported')}: {importResult.created}</span>
                  <span className="text-muted-foreground">{t('products.skipped')}: {importResult.skipped}</span>
                  <span className={importResult.failed ? 'text-destructive' : 'text-muted-foreground'}>
                    {t('products.failedRows')}: {importResult.failed}
                  </span>
                </div>
                {importResult.results.some((r: any) => r.status !== 'created') && (
                  <div className="max-h-40 overflow-y-auto rounded-md border">
                    <Table>
                      <TableBody>
                        {importResult.results
                          .filter((r: any) => r.status !== 'created')
                          .map((r: any) => (
                            <TableRow key={r.row}>
                              <TableCell className="w-14 text-xs text-muted-foreground">#{r.row}</TableCell>
                              <TableCell className="w-28 font-mono text-xs">{r.sku || '—'}</TableCell>
                              <TableCell className="text-xs">{r.message}</TableCell>
                            </TableRow>
                          ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setImportOpen(false)}>{t('common.close')}</Button>
            <Button onClick={runImport} disabled={importRows.length === 0 || importing}>
              {importing ? t('common.loading') : t('products.importCount', { count: importRows.length })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk price */}
      <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('products.bulkPrices')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('products.bulkPricesHint')}</p>
          <Textarea rows={8} dir="ltr" placeholder={'PAN-550,95,120\nINV-5K,,780'} value={bulkCsv} onChange={(e) => setBulkCsv(e.target.value)} />
          {bulkRows.length > 0 && (
            <div className="max-h-48 overflow-y-auto rounded-md border">
              <table className="w-full text-xs">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="px-2 py-1 text-start">{t('products.sku')}</th>
                    <th className="px-2 py-1 text-end">{t('products.costPrice')}</th>
                    <th className="px-2 py-1 text-end">{t('products.salePrice')}</th>
                  </tr>
                </thead>
                <tbody>
                  {bulkRows.map((r, i) => (
                    <tr key={i} className={r.bad ? 'bg-destructive/10 text-destructive' : ''}>
                      <td className="px-2 py-1 font-mono" dir="ltr">{r.sku}</td>
                      <td className="px-2 py-1 text-end tabular-nums">{r.costPrice ?? '—'}</td>
                      <td className="px-2 py-1 text-end tabular-nums">{r.salePrice ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {bulkRows.some((r) => r.bad) && <p className="text-xs text-destructive">{t('products.bulkPricesBad')}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={runBulk} disabled={!bulkRows.length || bulkRows.some((r) => r.bad)}>{t('products.apply')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        usagePath={deleteTarget ? `/products/${deleteTarget.id}/usage` : undefined}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        requireText={t('common.deleteWord')}
        onConfirm={async () => {
          try {
            const { data } = await api.delete(`/products/${deleteTarget.id}`);
            toast.success(data?.mode === 'PURGED' ? t('common.purgedToast') : t('common.archivedToast'));
            invalidateCache('products');
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />
    </div>
  );
}
