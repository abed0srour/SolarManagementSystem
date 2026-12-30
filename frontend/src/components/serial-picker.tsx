'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLatest } from '../lib/use-latest';
import { api } from '../lib/api';
import Combobox, { ComboboxOption } from './combobox';
import { useTranslations } from 'next-intl';

interface Props {
  productId: string;
  /** How many serials this line needs (selection is capped at this). */
  max?: number;
  value: string[];
  onChange: (serials: string[]) => void;
  placeholder?: string;
  className?: string;
  /** Extra query filters; defaults to in-stock units. E.g. { status: 'SOLD', salesOrderId } for refunds. */
  params?: Record<string, any>;
}

/** Multi-select over a product's serial numbers (in-stock by default). */
export default function SerialPicker({ productId, max, value, onChange, placeholder, className, params }: Props) {
  const [options, setOptions] = useState<ComboboxOption[]>([]);
  const t = useTranslations();
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [pending, setPending] = useState(false);
  const [cut, setCut] = useState<{ shown: number; total: number } | null>(null);
  const claim = useLatest();

  const fetchUnits = useCallback(
    (serial: string | undefined, isLatest: () => boolean) => {
      api
        .get('/inventory/units', {
          params: { productId, status: 'IN_STOCK', ...params, serial: serial || undefined, pageSize: 50 },
        })
        .then((r) => {
          if (!isLatest()) return;
          setPending(false);
          const shown = (r.data.items ?? []).length;
          const total = Number(r.data.total ?? shown);
          setCut(total > shown ? { shown, total } : null);
          setFailed(false);
          setOptions(
            (r.data.items ?? []).map((u: any) => ({
              value: u.serialNumber,
              label: u.serialNumber,
              sub: u.warehouse?.name ?? null,
              mono: true,
            })),
          );
        })
        .catch(() => {
          if (!isLatest()) return;
          setPending(false);
          setCut(null);
          setOptions([]);
          setFailed(true);
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [productId, JSON.stringify(params)],
  );

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return (
    <Combobox
      multiple
      max={max}
      value={value}
      onChange={onChange}
      options={options}
      placeholder={placeholder}
      className={className}
      emptyText={failed ? t('errors.loadFailed') : '—'}
      // Fetch immediately when the list opens; only debounce actual typing.
      pending={pending}
      footer={cut ? t('common.moreResults', cut) : undefined}
      onOpen={() => {
        if (timer.current) clearTimeout(timer.current);
        setPending(true);
        fetchUnits(undefined, claim());
      }}
      onSearch={(q) => {
        if (timer.current) clearTimeout(timer.current);
        setPending(true);
        const isLatest = claim();
        timer.current = setTimeout(() => fetchUnits(q, isLatest), 250);
      }}
    />
  );
}
