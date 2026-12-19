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
- `src/`: Electron shell (see "The shell" below). Typechecked and unit-tested, but **never launched as a real window yet**.
- Backend: `backend/src/sync/` (cloud apply, desktop client, endpoints). Endpoints 404 unless
  `SYNC_CLOUD_ENABLED=1` (cloud) or `DESKTOP_MODE=1` (desktop) is set.

## Run the tests (real Postgres 17, own temp cluster, own port)
    cd backend && npx jest src/sync
Set `SYNC_TEST_PG_BIN` if Postgres is not in `C:\Program Files\PostgreSQL\17\bin`.

## Before this goes near production
- Promote `SyncAppliedBatch`/`SyncConflict` to the cloud via a reviewed `supabase/migrations` file.
- Add `SYNC_CLOUD_ENABLED=1` on the cloud backend only after a staging run.
- Phase 1: triggers on every table, generated from the schema; cloud-to-local pull; counters as differences.

## The shell (`desktop/src`)
| File | Job |
|---|---|
| `main.ts` | Single-instance lock, starts Postgres, applies schema, starts and supervises the backend, opens the window, quit guard |
| `vault-key.ts` | Per-device key (32 random bytes) wrapped by Electron `safeStorage` (Windows DPAPI) in `vault.key`. Refuses to run if DPAPI is unavailable. An unreadable key is replaced (old file kept aside); offline sign-in then needs one online sign-in to be set up again |
| `supervisor.ts` | Restarts the backend after a crash (1 s doubling to 30 s, gives up after 6 in a row and offers "Try again"). Stops it politely, then force-kills the whole process tree |
| `config.ts` | Reads `desktop-config.json` (app data folder) and environment variables. Public values only |
| `preload.ts` | `window.desktop`: `isDesktop`, `platform`, `backend.status()`, `backend.restart()`, `backend.onStatus(cb)` |

How the backend is kept from being orphaned: it is started with an IPC channel, and closes itself when that channel drops (the shell quits, or dies). The Postgres server is stopped with `pg_ctl` on quit; if the shell is killed hard, the next start finds the old server still running and reuses it.

The quit guard asks the backend for the unsent-change count at `GET /api/sync/pending`, using a random per-launch secret (`DESKTOP_CONTROL_TOKEN`). Without that secret the route answers 404.

## Settings
Copy `desktop/.env.example` into the environment, or into `desktop-config.json` in the app data folder.
- `SYNC_CLOUD_URL`: where Sync pushes to.
- `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the public key): needed for offline sign-in. Without them enroll answers "not configured" and the app still works online.
- `DESKTOP_VAULT_KEY` and `DESKTOP_CONTROL_TOKEN` are set by the shell. Never set or log them by hand.
- The UI must be built with `NEXT_PUBLIC_DESKTOP=1` (it is inlined at build time) and served with `API_URL=http://127.0.0.1:4010` so `/api` reaches the local backend.

## Tests
    cd desktop && npm test        # vault key, config, supervisor (real child processes)
