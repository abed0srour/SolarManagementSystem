'use client';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { errMsg, fmtDateTime } from '../lib/api';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

function Notice({ text, onRetry, busy, className }: { text: string; onRetry?: () => void; busy?: boolean; className?: string }) {
  const t = useTranslations();
  return (
    <div
      role="alert"
      className={cn('flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3', className)}
    >
      <div className="flex items-center gap-2 text-sm text-destructive">
        <TriangleAlert className="h-4 w-4 shrink-0" />
        <span>{text}</span>
      </div>
      <Button size="sm" variant="outline" disabled={busy} onClick={onRetry ?? (() => window.location.reload())}>
        {t('errors.retry')}
      </Button>
    </div>
  );
}

/**
 * Shown where data could not be loaded, so that a failure never passes for an
 * empty list, a zero or a record that does not exist. Without `onRetry` the
 * page is reloaded.
 */
export default function LoadError({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }) {
  const t = useTranslations();
  return <Notice text={`${t('errors.loadFailed')} ${errMsg(error)}`} onRetry={onRetry} className={className} />;
}

/** Shown over saved figures when fetching fresh ones failed. Renders nothing otherwise. */
export function StaleNotice({
  error,
  savedAt,
  onRetry,
  busy,
  className,
}: {
  error: unknown;
  savedAt?: number;
  onRetry: () => void;
  busy?: boolean;
  className?: string;
}) {
  const t = useTranslations();
  if (!error || !savedAt) return null;
  return <Notice text={t('errors.staleData', { time: fmtDateTime(new Date(savedAt)) })} onRetry={onRetry} busy={busy} className={className} />;
}
