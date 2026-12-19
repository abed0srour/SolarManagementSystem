# Phase 2 notes (staging reminders, not applied anywhere)

## NumberLease: cloud migration to promote after staging validation
- `desktop/sql/005_number_grant_cloud.sql` creates `"SyncNumberGrant"` (one row per reserved block, unique on tenantId + requestId + entity).
  It stays OUT of `supabase/migrations` until staging is validated; production is untouched.
- Required with it: the sync cloud flag (`SYNC_CLOUD_ENABLED=1`) on the API serving `POST /api/sync/lease`.
- Reserving a block is `UPDATE "NumberSequence" SET "nextNumber" = "nextNumber" + N`. The website keeps numbering one at a time; a block is just
  a jump of the counter, so the website cannot issue a number inside it. Numbers are therefore unique but not chronological across devices.
- `SyncNumberGrant` grows by one row per entity per refill. Add trimming (e.g. rows older than 90 days) in the same staging pass as `SyncFeed` trimming.
  A grant row is only needed to answer a repeated request id, so old rows are safe to delete.
- Local `"NumberLease"` (already in `001_sync_infrastructure.sql`) is device-local and never synced. Overflow numbers (`D1-INV-00001`) live there too.
- Settings: block 40, refill at 10 or fewer, overflow prefix `D1-` (SyncState key `lease.overflowPrefix`).
- Known limits: overflow numbers are never renumbered after reconnecting; the cloud never sees a gap report (unused numbers in a block are simply skipped).
