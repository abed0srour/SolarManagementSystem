'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { invalidateCache } from '../lib/cache';
import { useSingleFlight } from '../lib/use-single-flight';
import Field from './form-field';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { FormattedNumberInput } from './ui/formatted-number-input';
import { Input } from './ui/input';
import { Select } from './ui/select';

interface Props {
  /** What was typed in the picker. */
  typed: string;
  onClose: () => void;
  /** Receives the new product, or the existing one chosen instead. */
  onPicked: (product: any) => void;
}

const plain = (v: string) => v.trim().toLowerCase();

/** Add a stock product without leaving the order or quotation being written. */
export default function QuickProductDialog({ typed, onClose, onPicked }: Props) {
  const t = useTranslations();
  const [form, setForm] = useState({ name: typed, subCategoryId: '', salePrice: '', costPrice: '', trackSerials: true });
  const [subCategories, setSubCategories] = useState<any[] | null>(null);
  const [missing, setMissing] = useState<Partial<Record<'name' | 'subCategoryId' | 'salePrice', boolean>>>({});
  const [matches, setMatches] = useState<any[]>([]);
  const [saving, once] = useSingleFlight();

  const set = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }));
    setMissing({});
  };

  useEffect(() => {
    let cancelled = false;
    api
      .get('/categories')
      .then((r) => {
        if (cancelled) return;
        setSubCategories(
          r.data.flatMap((c: any) => c.subCategories.map((s: any) => ({ id: s.id, label: `${c.name} / ${s.name}` }))),
        );
      })
      .catch((e) => !cancelled && toast.error(errMsg(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  // A product with this name may be in the catalogue already.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (!form.name.trim()) {
        setMatches([]);
        return;
      }
      try {
        const { data } = await api.get('/products', { params: { search: form.name.trim(), pageSize: 20 } });
        if (!cancelled) setMatches((data.items ?? []).filter((p: any) => plain(p.name) === plain(form.name)).slice(0, 3));
      } catch {
        // Only a hint; saving still works without it.
        if (!cancelled) setMatches([]);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [form.name]);

  const use = (product: any) => {
    onPicked(product);
    onClose();
  };

  const save = () => once(async () => {
    const found = {
      name: !form.name.trim(),
      subCategoryId: !form.subCategoryId,
      // Zero is a real answer, but it has to be typed.
      salePrice: form.salePrice === '',
    };
    setMissing(found);
    if (Object.values(found).some(Boolean)) return;
    try {
      const { data: generated } = await api.get('/products/generate-sku', { params: { subCategoryId: form.subCategoryId } });
      const { data: product } = await api.post('/products', {
        sku: generated.sku,
        name: form.name.trim(),
        subCategoryId: form.subCategoryId,
        salePrice: Number(form.salePrice),
        costPrice: form.costPrice === '' ? undefined : Number(form.costPrice),
        trackSerials: form.trackSerials,
        requireSerialOnSale: form.trackSerials,
      });
      invalidateCache('products');
      toast.success(t('common.saved'));
      use(product);
    } catch (e) {
      toast.error(errMsg(e));
    }
  });

  const required = (key: keyof typeof missing) =>
    missing[key] ? <span className="text-destructive">{t('validation.required')}</span> : undefined;

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('products.newProduct')}</DialogTitle>
        </DialogHeader>
        <form
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void save();
          }}
        >
          <Field label={t('common.name')} hint={required('name')}>
            <Input autoFocus aria-label={t('common.name')} value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field
            label={t('products.subCategory')}
            hint={subCategories?.length === 0 ? t('products.noSubCategories') : required('subCategoryId')}
          >
            <Select aria-label={t('products.subCategory')} value={form.subCategoryId} onChange={(e) => set({ subCategoryId: e.target.value })}>
              <option value="">—</option>
              {subCategories?.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
            </Select>
          </Field>
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label={t('products.salePrice')} hint={required('salePrice')}>
              <FormattedNumberInput
                placeholder="0.00"
                maxDecimals={2}
                aria-label={t('products.salePrice')}
                value={form.salePrice}
                onChange={(e) => set({ salePrice: e.target.value })}
              />
            </Field>
            <Field label={t('products.costPrice')}>
              <FormattedNumberInput
                placeholder="0.00"
                maxDecimals={2}
                aria-label={t('products.costPrice')}
                value={form.costPrice}
                onChange={(e) => set({ costPrice: e.target.value })}
              />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={form.trackSerials}
              onChange={(e) => set({ trackSerials: e.target.checked })}
            />
            {t('products.trackSerials')}
          </label>
          {matches.length > 0 && (
            <div role="status" className="space-y-2 rounded-md border bg-muted/40 p-3">
              <p className="text-xs font-medium">{t('products.possibleDuplicate')}</p>
              {matches.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 truncate">
                    {p.name}
                    <span dir="ltr" className="ms-2 font-mono text-xs text-muted-foreground">{p.sku}</span>
                  </span>
                  <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => use(p)}>
                    {t('products.useThisProduct')}
                  </Button>
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? t('common.loading') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
