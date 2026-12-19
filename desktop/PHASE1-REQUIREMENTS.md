# Offline sync: Phase 1 mandatory requirements

Decided at the end of Phase 0. None of these are optional.

1. **Counters travel as deltas, not whole-row overwrites.** Covers:
   - `StockLevel.quantity`, `StockLevel.reserved`
   - `Client.storeCredit`
   - `PurchaseOrder.paidAmount`, `PurchaseOrder.returnedAmount`
   - `Invoice.paidAmount`
   - `PurchaseOrderItem.receivedQty`, `PurchaseOrderItem.returnedQty`
2. **Decimals travel as strings** over JSON, never JS numbers.
3. **HTTP transport integration test.** Exercise the real cloud endpoints (`/sync/schema`, `/sync/applied`, `/sync/push`) and the desktop `/sync/run` path, not just `apply.ts` called directly.
4. **`Product.costPrice` recalculation strategy.** Offline PO receipts and cloud edits must not silently clobber the weighted-average cost (recompute on apply, or send inputs instead of the result).
5. **Schema fingerprint must include `information_schema` data types** (data_type, numeric precision/scale, nullability, defaults), not only column names.

## Other known follow-ups

- Triggers on every table, generated from the schema.
- Cloud-to-local pull (change feed), auto-sync on reconnect, conflict-resolution screen.
- `NumberLease` reservation logic (Phase 2), prefix-ready.
- Promote `SyncAppliedBatch` and `SyncConflict` to the cloud via a reviewed `supabase/migrations` file, only after staging validation and Phase 1 design. Not written yet, on purpose.
- Electron app was never launched; `desktop/` was never typechecked.
- `backup.service.ts` has no per-tenant snapshot function; Phase 1 initial-seed needs one.

## Reminders for the staging migration (decided, not done)

- `003_cloud_feed.sql` stays in `desktop/sql` and OUT of `supabase/migrations` until staging is ready.
- The staging migration must add `SyncFeed` trimming: delete rows older than 30 days, and only rows every active device cursor has already passed (never trim past the oldest device's `pull.cursor`). A device that falls behind the trim point must re-bootstrap (new snapshot), so the pull needs a clear "cursor too old" answer first.
- Benchmark the write overhead on staging before production: `SyncFeed` adds one extra row write per change, with triggers on 44 tables. Measure the busiest flows (POS sale, PO receiving) with and without the triggers.
- `SyncAppliedBatch` / `SyncConflict` need the same reviewed migration; the cloud-side `SyncConflict` is audit only, the desktop's conflict screen works from its own parked changes.

## Decisions

- `profiles` stays cloud-only; offline sign-in is designed in Phase 2.
- `backup.*` and `desktop.*` Setting keys never sync.
