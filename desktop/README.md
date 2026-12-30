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
| `serve-frontend.ts` | Child process that runs the built UI server and exits when the shell's IPC channel drops (no orphan holding the port) |
| `migrations.ts` / `postgres-manager.ts` | Local migration runner (see "Updating an existing install") and the bundled Postgres |
| `preload.ts` | `window.desktop`: `isDesktop`, `platform`, `backend.status()`, `backend.restart()`, `backend.onStatus(cb)` |

How the backend is kept from being orphaned: it is started with an IPC channel, and closes itself when that channel drops (the shell quits, or dies). The Postgres server is stopped with `pg_ctl` on quit; if the shell is killed hard, the next start finds the old server still running and reuses it.

The quit guard asks the backend for the unsent-change count at `GET /api/sync/pending`, using a random per-launch secret (`DESKTOP_CONTROL_TOKEN`). Without that secret the route answers 404.

## Settings
Copy `desktop/.env.example` into the environment, or into `desktop-config.json` in the app data folder.
- `SYNC_CLOUD_URL`: where Sync pushes to.
- `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the public key): needed for offline sign-in. Without them enroll answers "not configured" and the app still works online.
- `DESKTOP_VAULT_KEY` and `DESKTOP_CONTROL_TOKEN` are set by the shell. Never set or log them by hand.
- `DESKTOP_FRONTEND_PORT` (default 4011): port of the UI server the shell starts. Set `DESKTOP_FRONTEND_URL` instead to use a dev server; the shell then starts none.

## Build steps (nothing below is committed: `desktop/pgsql`, `desktop/app` are git-ignored)
1. **Postgres 17**: `node desktop/scripts/setup-pgsql.mjs --from "C:\Program Files\PostgreSQL\17"` (copies bin, lib, share; checks it is 17). Or `--zip <file> --sha256 <hash>` / `--url <link> --sha256 <hash>` for the EnterpriseDB binaries zip; a file whose hash does not match is never unpacked.
2. **UI**: `SUPABASE_URL=... SUPABASE_ANON_KEY=... node desktop/scripts/build-frontend.mjs`. Builds with `NEXT_PUBLIC_DESKTOP=1`, `API_URL=http://127.0.0.1:4010` and output `standalone` into its own folder (`frontend/.next-desktop`, so a running `next dev` is not disturbed), then copies the self-contained server to `desktop/app/frontend`. These values are fixed into the build: a different backend port needs a rebuild (`DESKTOP_BACKEND_PORT=... `).
3. `cd desktop && npm start` runs from source: the shell uses `backend/dist/src/main.js` (so run `cd backend && npm run build` first).

## Making the Windows installer
Windows only. Steps 1 and 2 above must be done first (Postgres and UI), then, inside `desktop/`:

    SYNC_CLOUD_URL=https://<your-cloud-api> SUPABASE_URL=https://<project>.supabase.co SUPABASE_ANON_KEY=<public anon key> npm run dist:win

(The three values are optional here; see "Settings after install".) The script does three things:
- `npm run build` compiles the shell.
- `scripts/stage-package.mjs` fills `desktop/stage/`: the backend compiled there (the running dev server's `backend/dist` is not touched), its production-only `node_modules` and a fresh Prisma client, the UI, Postgres, the SQL files and `desktop-config.json`. It fails if any `.env` file ends up in there.
- `electron-builder` packs that into `desktop/release/SolarStore-Setup-<version>.exe` (NSIS, per-user: no admin rights, installs under the user's own programs folder).

`npm run dist:dir` builds the unpacked app only (`desktop/release/win-unpacked/`), good for a quick first launch without making the installer. `stage/` and `release/` are git-ignored.

Installed layout: the program files sit in `resources/` laid out like the repo (`backend/dist`, `desktop/pgsql`, `desktop/app/frontend`, `desktop/sql`, `supabase/migrations`). Data lives in `%APPDATA%\solar-store-desktop\`: `pgdata`, `backups`, `files` (uploads), logs, `vault.key`, `desktop-config.json`. Uninstalling keeps that folder.

### Settings after install (no rebuild, no secrets in the installer)
`desktop-config.json` is read from two places; the later one wins, and environment variables win over both:
1. `resources/desktop-config.json`: public defaults written at build time from the three variables above (or `{}`).
2. `%APPDATA%\solar-store-desktop\desktop-config.json`: edit by hand, e.g. `{"SYNC_CLOUD_URL": "https://...", "SUPABASE_URL": "https://...", "SUPABASE_ANON_KEY": "..."}`. Restart the app after editing.
Only public values go in either file. The Supabase URL and anon key are also baked into the UI build (step 2); the file values are for the offline sign-in on the local server.

### Unsigned installer and Windows SmartScreen
The installer is **not code-signed**. Windows SmartScreen will say "Windows protected your PC": click **More info**, then **Run anyway**. Expected until a code-signing certificate is bought; it is not a virus warning. Do this only for the installer you built yourself.

### Auto-update (on in installed copies)
- The installer ships with `{"AUTO_UPDATE": "1"}`; put `{"AUTO_UPDATE": "0"}` in the PC's `desktop-config.json` to turn it off. A dev run never contacts an update server.
- It checks once, 30 seconds after launch. Nothing downloads or installs by itself: the app asks "Download?" and then "Restart and install?". Offline, a missing release or a bad feed is one line in `desktop.log` (app data folder), never an error screen. Unsigned installers update fine.
- Feed: GitHub Releases of this repository (written into the installer as `app-update.yml`), or a plain https folder via `UPDATE_FEED_URL` in the config (http is ignored). **A private GitHub repository cannot serve updates to the PC without a token, and a token must not be put on the PC: use a public releases repo or `UPDATE_FEED_URL`.**
- To ship an update: raise `version` in `desktop/package.json`, run `npm run dist:win` (it never publishes; `--publish never`), then upload `SolarStore-Setup-<version>.exe`, its `.blockmap` and `latest.yml` from `desktop/release/` to a release (or the folder). Installing restarts through the normal quit path (unsent-changes warning included); a pre-update database backup is taken on the next start if the schema changed.
- Not tested end to end yet: it needs two real released versions.

### Soak test
`SOAK-TEST.md` is the 4-hour offline checklist (BitLocker check, UI rebuild with the real public values, the timed steps, pass criteria). `scripts/soak-monitor.mjs` records pending changes, conflicts, number-lease blocks and backend/UI health into the test data folder, read-only, and prints a pass/check report. The shell's own notes (migrations, restarts, updates) are in `desktop.log` in the app data folder.

### Handing it to the PC
- **USB**: copy `SolarStore-Setup-<version>.exe` to a stick and run it on the PC.
- **GitHub Releases** (when you choose to publish): put the `.exe` on a private repository release and download it on the PC. Do not attach `desktop-config.json` from your machine or any `.env` file. Nothing here publishes anything by itself.
- First launch needs internet once (sign in online, which sets up offline sign-in).

## Updating an existing install (migrations)
Every start runs the migration runner. It never wipes data.
- Order: `sql/000` (auth stub), then every `supabase/migrations` file, then the other desktop files in number order. Each runs once in its own transaction and is recorded in `desktop_migrations` with a checksum. A failing file rolls back completely and the app does not start; nothing already applied is touched.
- `desktop/sql/targets.json` says which files are for the PC (`desktop`) and which for the cloud only (`cloud`: 003, 004, 005). A new file in `desktop/sql` that is not listed stops the app on purpose, so every file gets a decision. Cloud-only files are never applied on a PC.
- `*_triggers.sql` files are repeatable: they re-run whenever their content changed or any other migration just ran, so a table added by a later schema update gets its capture trigger (after `sync-tables.ts` lists it and the file is regenerated).
- Before the first change to a database that already has data, a `pg_dump` backup is written to `backups/` next to `pgdata` (newest 3 kept). If the backup fails the update does not start.
- An applied file that was edited afterwards is reported in the log and not re-run.
- Developer installs from before this runner may already have the cloud-only 003-005 tables; they are harmless but a fresh `pgdata` is cleaner.

## Tests
    cd desktop && npm test        # vault key, config, supervisor (real child processes), migration runner (throwaway Postgres 17; set SYNC_TEST_PG_BIN if not at the default path)
