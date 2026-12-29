/**
 * Status changes that scheduled jobs make on their own, from the date alone.
 *
 * The website and a desktop can both make them while apart, and neither is a
 * person's edit, so they must not hold a batch back. Only these are forgiven:
 * any other difference stays a conflict, because an identical status written by
 * a person (order received, order confirmed) is what stops the same goods being
 * moved twice.
 */
import type { PoolClient } from 'pg';
import { SyncChangeRow } from './types';

interface AutoMark {
  to: string;
  from: string[];
  /** The mark is only automatic once this date has passed. */
  date: string;
}

const AUTO_MARKS: Record<string, AutoMark> = {
  Invoice: { to: 'OVERDUE', from: ['UNPAID', 'PARTIALLY_PAID'], date: 'dueDate' },
  PaymentSchedule: { to: 'OVERDUE', from: ['PENDING'], date: 'dueDate' },
  Quotation: { to: 'EXPIRED', from: ['DRAFT', 'SENT'], date: 'validUntil' },
  MaintenanceContract: { to: 'EXPIRED', from: ['ACTIVE'], date: 'endDate' },
};

const differs = (change: SyncChangeRow, col: string) => JSON.stringify(change.oldRow?.[col]) !== JSON.stringify(change.newRow?.[col]);

/** The desktop's change is nothing but a scheduled job's mark: the cloud's own job covers it. */
export async function isOnlyAutoMark(client: PoolClient, change: SyncChangeRow): Promise<boolean> {
  const mark = AUTO_MARKS[change.table];
  if (!mark || change.op !== 'UPDATE' || !change.oldRow || !change.newRow) return false;
  if (!mark.from.includes(String(change.oldRow['status'])) || change.newRow['status'] !== mark.to) return false;
  if (Object.keys(change.newRow).some((c) => c !== 'status' && differs(change, c))) return false;
  const passed = await client.query(`SELECT $1::timestamp < (now() AT TIME ZONE 'utc') AS passed`, [change.newRow[mark.date] ?? null]);
  return passed.rows[0].passed === true;
}

/**
 * The cloud row differs from what the desktop saw only because a cloud job marked it.
 * Returns the columns to leave as the cloud has them, or null when something else changed too.
 */
export async function columnsMarkedByCloud(
  client: PoolClient,
  change: SyncChangeRow,
  notCompared: string[],
): Promise<string[] | null> {
  const mark = AUTO_MARKS[change.table];
  if (!mark || change.op !== 'UPDATE' || !change.oldRow) return null;
  if (!mark.from.includes(String(change.oldRow['status']))) return null;
  const table = `"${change.table}"`;
  const found = await client.query(
    `SELECT t."status"::text = $4 AND t."${mark.date}" < (now() AT TIME ZONE 'utc')
            AND (pg_temp.sync_encode(to_jsonb(t), $5) - $3::text[]) = (pg_temp.sync_numnorm($2::jsonb, $5) - $3::text[]) AS only_mark
       FROM ${table} t WHERE t."id" = $1`,
    [change.rowId, JSON.stringify(change.oldRow), [...notCompared, 'status'], mark.to, table],
  );
  if (found.rows[0]?.only_mark !== true) return null;
  // The mark stands unless the desktop itself set the status or moved the date.
  return differs(change, 'status') || differs(change, mark.date) ? [] : ['status'];
}
