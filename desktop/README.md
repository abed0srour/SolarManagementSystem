# Desktop (offline) — Phase 0

Local/dev only. Nothing here runs against production, and none of the SQL in
`desktop/sql/` is in `supabase/migrations/`, so `supabase db push` cannot carry it
to the cloud.

## What exists
- `sql/000_auth_stub.sql`: minimal `auth` schema so the real Supabase migrations apply locally.
- `sql/001_sync_infrastructure.sql`: the 5 sync tables (`SyncChange`, `SyncAppliedBatch`, `SyncState`,
  `SyncConflict`, `NumberLease`) and the capture trigger function.
- `sql/002_sync_triggers.sql`: GENERATED capture triggers for every pushed table (see `backend/src/sync/core/sync-tables.ts`).
- `sql/003_cloud_feed.sql` + GENERATED `sql/004_cloud_feed_triggers.sql`: the CLOUD change feed (`SyncFeed`), staging only until promoted by a reviewed migration.
- `src/`: Electron main process, bundled-Postgres manager, preload. **Not yet launched** (Electron is not installed).
- Backend: `backend/src/sync/` (cloud apply, desktop client, endpoints). Endpoints 404 unless
  `SYNC_CLOUD_ENABLED=1` (cloud) or `DESKTOP_MODE=1` (desktop) is set.

## Run the tests (real Postgres 17, own temp cluster, own port)
    cd backend && npx jest src/sync
Set `SYNC_TEST_PG_BIN` if Postgres is not in `C:\Program Files\PostgreSQL\17\bin`.

## Before this goes near production
- Promote `SyncAppliedBatch`/`SyncConflict` to the cloud via a reviewed `supabase/migrations` file.
- Add `SYNC_CLOUD_ENABLED=1` on the cloud backend only after a staging run.
- Phase 1: triggers on every table, generated from the schema; cloud-to-local pull; counters as differences.
