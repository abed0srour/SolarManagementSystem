'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fmtMoney } from '../lib/api';
import { getClaims } from '../lib/auth';
import { useLatest } from '../lib/use-latest';
import Combobox, { ComboboxOption } from './combobox';
import QuickContactDialog from './quick-contact-dialog';
import QuickProductDialog from './quick-product-dialog';
import { useTranslations } from 'next-intl';

interface Props {
  endpoint: string;
  value: any | null;
  onChange: (value: any | null) => void;
  getLabel: (opt: any) => string;
  getSub?: (opt: any) => string | null;
  placeholder?: string;
  extraParams?: Record<string, any>;
  className?: string;
  required?: boolean;
  action?: { label: (query: string) => string; onSelect: (query: string) => void };
}

/**
 * Searchable async combobox for picking an entity from a list endpoint.
 *
 * Callers work in whole records — `value` and `onChange` carry the entity, not
 * an id — so the fetched rows are kept alongside the flattened options and
 * mapped back on selection.
 */
export function EntityPicker({ endpoint, value, onChange, getLabel, getSub, placeholder, extraParams, className, required, action }: Props) {
  const [options, setOptions] = useState<ComboboxOption[]>([]);
  const rows = useRef<Map<string, any>>(new Map());
  const t = useTranslations();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [cut, setCut] = useState<{ shown: number; total: number } | null>(null);
  const claim = useLatest();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchRows = useCallback(
    (search: string | undefined, isLatest: () => boolean) => {
      api
        .get(endpoint, { params: { search: search || undefined, pageSize: 20, ...extraParams } })
        .then((r) => {
          if (!isLatest()) return;
          const items: any[] = Array.isArray(r.data) ? r.data : (r.data.items ?? []);
          rows.current = new Map(items.map((i) => [i.id, i]));
          setOptions(items.map((i) => ({ value: i.id, label: getLabel(i), sub: getSub?.(i) ?? null })));
          setFailed(false);
          const total = Number(r.data.total ?? items.length);
          setCut(total > items.length ? { shown: items.length, total } : null);
          setPending(false);
        })
        // An empty list alone would invite creating a record that already exists.
        .catch(() => {
          if (!isLatest()) return;
          setOptions([]);
          setFailed(true);
          setCut(null);
          setPending(false);
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [endpoint, JSON.stringify(extraParams)],
  );

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return (
    <Combobox
      value={value ? { value: value.id, label: getLabel(value) } : null}
      onChange={(o) => onChange(o ? (rows.current.get(o.value) ?? null) : null)}
      options={options}
      emptyText={failed ? t('errors.loadFailed') : undefined}
      placeholder={placeholder}
      className={className}
      required={required}
      pending={pending}
      action={action}
      footer={cut ? t('common.moreResults', cut) : undefined}
      onOpen={() => {
        if (timer.current) clearTimeout(timer.current);
        setPending(true);
        fetchRows(undefined, claim());
      }}
      onSearch={(q) => {
        if (timer.current) clearTimeout(timer.current);
        setPending(true);
        const isLatest = claim();
        timer.current = setTimeout(() => fetchRows(q, isLatest), 250);
      }}
    />
  );
}

/** Only decides whether the button shows; the server enforces the permission itself. */
function useCanEditCatalogue(wanted: boolean) {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    getClaims().then((claims) => {
      if (cancelled || !claims) return;
      // An empty list means "the role's defaults".
      const { appRole, permissions } = claims;
      setAllowed(permissions.length ? permissions.includes('catalog.write') : ['ADMIN', 'MANAGER'].includes(appRole));
    });
    return () => {
      cancelled = true;
    };
  }, [wanted]);
  return allowed;
}

const productStock = (p: any) =>
  Array.isArray(p.stockLevels) ? p.stockLevels.reduce((s: number, l: any) => s + Number(l.quantity ?? 0), 0) : null;

/** With `allowCreate`, someone who is not a client yet can be added from the list itself. */
export function ClientPicker({ allowCreate, ...p }: Omit<Props, 'endpoint' | 'getLabel' | 'action'> & { allowCreate?: boolean }) {
  const t = useTranslations();
  const [typed, setTyped] = useState<string | null>(null);

  return (
    <>
      <EntityPicker
        endpoint="/clients"
        getLabel={(c) => c.name}
        getSub={(c) => c.phone ?? c.email ?? null}
        action={
          allowCreate
            ? { label: (q) => (q ? t('clients.newClientNamed', { name: q }) : t('clients.newClient')), onSelect: setTyped }
            : undefined
        }
        {...p}
      />
      {typed !== null && <QuickContactDialog kind="client" typed={typed} onClose={() => setTyped(null)} onPicked={p.onChange} />}
    </>
  );
}
/** With `allowCreate`, a supplier not saved yet can be added from the list itself. */
export function SupplierPicker({ allowCreate, ...p }: Omit<Props, 'endpoint' | 'getLabel' | 'action'> & { allowCreate?: boolean }) {
  const t = useTranslations();
  const [typed, setTyped] = useState<string | null>(null);

  return (
    <>
      <EntityPicker
        endpoint="/suppliers"
        getLabel={(s) => s.name}
        getSub={(s) => s.phone ?? null}
        action={
          allowCreate
            ? { label: (q) => (q ? t('suppliers.newSupplierNamed', { name: q }) : t('suppliers.newSupplier')), onSelect: setTyped }
            : undefined
        }
        {...p}
      />
      {typed !== null && <QuickContactDialog kind="supplier" typed={typed} onClose={() => setTyped(null)} onPicked={p.onChange} />}
    </>
  );
}
/** With `allowCreate`, people who may edit the catalogue can add a product from the list itself. */
export function ProductPicker({ allowCreate, ...p }: Omit<Props, 'endpoint' | 'getLabel' | 'action'> & { allowCreate?: boolean }) {
  const t = useTranslations();
  const [typed, setTyped] = useState<string | null>(null);
  const canEditCatalogue = useCanEditCatalogue(Boolean(allowCreate));
  return (
    <>
    <EntityPicker
      endpoint="/products"
      getLabel={(x) => `${x.name} [${x.sku}]`}
      getSub={(x) => {
        const stock = productStock(x);
        const parts = [
          x.salePrice !== undefined ? fmtMoney(x.salePrice) : null,
          stock !== null ? t('common.inStockCount', { count: stock }) : null,
        ];
        return parts.filter(Boolean).join(' · ') || null;
      }}
      action={
        allowCreate && canEditCatalogue
          ? { label: (q) => (q ? t('products.newProductNamed', { name: q }) : t('products.newProduct')), onSelect: setTyped }
          : undefined
      }
      {...p}
    />
    {typed !== null && <QuickProductDialog typed={typed} onClose={() => setTyped(null)} onPicked={p.onChange} />}
    </>
  );
}
export const WarehousePicker = (p: Omit<Props, 'endpoint' | 'getLabel'>) => (
  <EntityPicker endpoint="/inventory/warehouses" getLabel={(w) => w.name} {...p} />
);
export const InvoicePicker = (p: Omit<Props, 'endpoint' | 'getLabel'> & { params?: Record<string, any> }) => (
  <EntityPicker endpoint="/invoices" getLabel={(i) => `${i.number} — ${i.client?.name ?? i.supplier?.name ?? ''}`} extraParams={p.params} {...p} />
);
/**
 * Pick the purchase order a supplier payment settles.
 *
 * The subtitle is what is still owed on it, because that is the number the
 * person is about to type into the amount box; having to open the order to
 * find it is how a payment ends up for the wrong figure.
 */
export const PurchaseOrderPicker = (p: Omit<Props, 'endpoint' | 'getLabel'> & { params?: Record<string, any> }) => {
  const t = useTranslations();
  return (
    <EntityPicker
      endpoint="/purchase-orders"
      getLabel={(o) => `${o.number} — ${o.supplier?.name ?? ''}`}
      getSub={(o) =>
        Number(o.remainingAmount ?? 0) > 0
          ? t('common.dueAmount', { amount: fmtMoney(o.remainingAmount, o.currency) })
          : t('common.settled')
      }
      extraParams={p.params}
      {...p}
    />
  );
};
