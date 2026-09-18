'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './button';

/**
 * Page controls for a list the page already holds in memory.
 *
 * Distinct from `DataTable`, which owns its own fetching and paginates on the
 * server. This is for the lists that arrive as part of a bigger payload — the
 * tabs on a client's or a supplier's profile — where the rows are already
 * here and the only question is how many to show at once.
 *
 * Renders nothing when everything fits on one page, so a short list is not
 * cluttered by controls that would do nothing.
 */
export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  /**
   * The true number of records behind this list, when the server sent only a
   * window of them. Stated plainly rather than hidden: a list silently
   * truncated at 200 looks exactly like a supplier who only ever had 200
   * transactions, and there is no way to tell from the screen.
   */
  available,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (p: number) => void;
  available?: number;
}) {
  const t = useTranslations();
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const truncated = available !== undefined && available > total;

  if (total <= pageSize && !truncated) return null;

  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-1 py-2 text-xs text-muted-foreground">
      <span>
        {t('dashboard.showingRows', { from, to, total })}
        {truncated && (
          <span className="ms-2 text-amber-600 dark:text-amber-400">
            {t('dateRange.windowed', { available })}
          </span>
        )}
      </span>
      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label={t('dashboard.previousPeriod')}
        >
          <ChevronLeft className="h-3.5 w-3.5 rtl:rotate-180" />
        </Button>
        <span className="px-2 font-medium tabular-nums">
          {page} / {totalPages}
        </span>
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
          aria-label={t('dashboard.nextPeriod')}
        >
          <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" />
        </Button>
      </div>
    </div>
  );
}

/**
 * Paging state plus the slice to render.
 *
 * Resets to page one whenever the list itself changes — applying a date
 * filter while sitting on page 9 of the old list would otherwise land on an
 * empty page, which reads as "the filter found nothing".
 */
export function usePaged<T>(rows: T[], pageSize = 10) {
  const [page, setPage] = useState(1);

  useEffect(() => {
    setPage(1);
  }, [rows]);

  const maxPage = Math.max(1, Math.ceil(rows.length / pageSize));
  // Deleting the last row on the last page can leave `page` past the end
  // before the effect above runs; clamping on read keeps that frame valid.
  const current = Math.min(page, maxPage);
  const slice = useMemo(
    () => rows.slice((current - 1) * pageSize, current * pageSize),
    [rows, current, pageSize],
  );

  return { page: current, setPage, slice, pageSize, total: rows.length };
}
