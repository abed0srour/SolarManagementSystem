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

## Offline sign-in (device-local, nothing to promote to production)

- `desktop/sql/006_device_credential.sql` creates `DeviceCredential` on the **desktop database only**. It is not synced, not in the cloud and not in `supabase/migrations`; the schema fingerprint ignores it.
- Environment the desktop shell must provide to the local backend (Electron shell wiring is the next step, not done yet):
  - `DESKTOP_VAULT_KEY` - 32 random bytes, base64. The shell creates it once, protects it with Electron `safeStorage` (DPAPI) and passes the unsealed value at start. Losing it only means people must sign in online once to set offline sign-in up again.
  - `SUPABASE_URL` and `SUPABASE_ANON_KEY` - the backend signs in / refreshes as the device itself (own refresh token, so the browser's session is never rotated under it).
- Frontend flag: `NEXT_PUBLIC_DESKTOP=1` in the desktop build only. Unset on the website, where every new code path is inert.
- Rules: 4-hour `offline:true` token (renewable while valid), 7 days max since the last online check, 3 free wrong passwords then 30 s doubling to 1 h, one store per device, no platform (super admin) accounts offline.
- Open: messages from `/auth/offline/*` are English only (not yet in the i18n files); offline sign-ins are not written to the login history.
