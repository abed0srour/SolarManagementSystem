'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { invalidateCache } from '../lib/cache';
import Field from './form-field';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { FormattedNumberInput } from './ui/formatted-number-input';
import { Input } from './ui/input';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Receives the saved catalogue record, ready to go on a line. */
  onCreated: (product: any) => void;
}

const EMPTY = { name: '', costPrice: '', salePrice: '' };
type FieldKey = keyof typeof EMPTY;

/**
 * Add a service to the catalogue without leaving the order being written.
 *
 * Always saved as a service: it carries no stock and no serials, so the order
 * can be confirmed straight away. The server files it under "Services"; the
 * rest of its details can be filled in later on the product page.
 */
export default function QuickServiceDialog({ open, onOpenChange, onCreated }: Props) {
  const t = useTranslations();
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(EMPTY);
    setErrors({});
  }, [open]);

  const set = (key: FieldKey, value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const validate = () => {
    const next: Partial<Record<FieldKey, string>> = {};
    if (!form.name.trim()) next.name = t('validation.required');
    for (const key of ['costPrice', 'salePrice'] as const) {
      // Zero is a real answer, but it has to be typed: a cost left blank by
      // accident would hide a loss from the below-cost warning.
      if (form[key] === '') next[key] = t('validation.required');
      else if (!Number.isFinite(Number(form[key])) || Number(form[key]) < 0) next[key] = t('validation.positiveNumber');
    }
    return next;
  };

  const save = async () => {
    if (saving) return;
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) return;

    setSaving(true);
    try {
      const { data: generated } = await api.get('/products/generate-sku');
      const { data: product } = await api.post('/products', {
        sku: generated.sku,
        name: form.name.trim(),
        costPrice: Number(form.costPrice),
        salePrice: Number(form.salePrice),
        isService: true,
      });
      invalidateCache('products');
      onCreated(product);
      toast.success(t('common.saved'));
      onOpenChange(false);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const errorHint = (key: FieldKey) =>
    errors[key] ? <span className="text-destructive">{errors[key]}</span> : undefined;

  return (
    // Held open while saving, so the order's lines cannot change underneath it.
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('orders.newService')}</DialogTitle>
          <DialogDescription>{t('orders.newServiceHint')}</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label={t('common.name')} hint={errorHint('name')}>
            <Input
              autoFocus
              aria-label={t('common.name')}
              aria-invalid={Boolean(errors.name)}
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label={t('products.costPrice')} hint={errorHint('costPrice')}>
              <FormattedNumberInput
                placeholder="0.00"
                maxDecimals={2}
                aria-label={t('products.costPrice')}
                aria-invalid={Boolean(errors.costPrice)}
                value={form.costPrice}
                onChange={(e) => set('costPrice', e.target.value)}
              />
            </Field>
            <Field label={t('products.salePrice')} hint={errorHint('salePrice')}>
              <FormattedNumberInput
                placeholder="0.00"
                maxDecimals={2}
                aria-label={t('products.salePrice')}
                aria-invalid={Boolean(errors.salePrice)}
                value={form.salePrice}
                onChange={(e) => set('salePrice', e.target.value)}
              />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? t('common.saving') : t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
