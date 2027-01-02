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
import { Input } from './ui/input';

interface Props {
  /** What was typed in the picker: a phone number or a name. */
  typed: string;
  onClose: () => void;
  /** Receives the new client, or the existing one chosen instead. */
  onPicked: (client: any) => void;
}

const digits = (v: string) => v.replace(/[\s()+-]/g, '');
const plain = (v: string) => v.trim().toLowerCase();
const looksLikePhone = (v: string) => /^[\d\s()+-]+$/.test(v) && digits(v).length >= 3;

/** Add a client without leaving the order or quotation being written. */
export default function QuickClientDialog({ typed, onClose, onPicked }: Props) {
  const t = useTranslations();
  const [name, setName] = useState(looksLikePhone(typed) ? '' : typed);
  const [phone, setPhone] = useState(looksLikePhone(typed) ? typed : '');
  const [address, setAddress] = useState('');
  const [nameMissing, setNameMissing] = useState(false);
  const [matches, setMatches] = useState<any[]>([]);
  const [saving, once] = useSingleFlight();

  // Someone with this name or number may be a client already.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      const terms = [name.trim(), phone.trim()].filter(Boolean);
      try {
        const found = await Promise.all(terms.map((search) => api.get('/clients', { params: { search, pageSize: 20 } })));
        if (cancelled) return;
        const same = new Map<string, any>();
        for (const c of found.flatMap((r) => r.data.items ?? [])) {
          const byName = name.trim() && plain(c.name) === plain(name);
          const byPhone = digits(phone) && digits(c.phone ?? '') === digits(phone);
          if (byName || byPhone) same.set(c.id, c);
        }
        setMatches([...same.values()].slice(0, 3));
      } catch {
        // Only a hint; saving still works without it.
        if (!cancelled) setMatches([]);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [name, phone]);

  const use = (client: any) => {
    onPicked(client);
    onClose();
  };

  const save = () => once(async () => {
    if (!name.trim()) {
      setNameMissing(true);
      return;
    }
    try {
      const { data } = await api.post('/clients', {
        name: name.trim(),
        type: 'INDIVIDUAL',
        tier: 'RETAIL',
        phone: phone.trim() || undefined,
        addresses: address.trim()
          ? [{ label: t('ui.main'), line1: address.trim(), isBilling: true, isInstallation: true }]
          : undefined,
      });
      invalidateCache('clients');
      toast.success(t('common.saved'));
      use(data);
    } catch (e) {
      toast.error(errMsg(e));
    }
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('clients.newClient')}</DialogTitle>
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
          <Field label={t('common.name')} hint={nameMissing ? <span className="text-destructive">{t('validation.required')}</span> : undefined}>
            <Input
              autoFocus
              aria-label={t('common.name')}
              aria-invalid={nameMissing}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameMissing(false);
              }}
            />
          </Field>
          <Field label={t('common.phone')}>
            <Input dir="ltr" aria-label={t('common.phone')} placeholder="e.g. +961 70 123 456" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <Field label={t('common.address')}>
            <Input aria-label={t('common.address')} value={address} onChange={(e) => setAddress(e.target.value)} />
          </Field>
          {matches.length > 0 && (
            <div role="status" className="space-y-2 rounded-md border bg-muted/40 p-3">
              <p className="text-xs font-medium">{t('clients.possibleDuplicate')}</p>
              {matches.map((c) => (
                <div key={c.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 truncate">
                    {c.name}
                    {c.phone && <span dir="ltr" className="ms-2 text-xs text-muted-foreground">{c.phone}</span>}
                  </span>
                  <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => use(c)}>
                    {t('clients.useThisClient')}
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
