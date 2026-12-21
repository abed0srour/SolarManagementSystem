# 4-hour offline soak test (packaged app)

Goal: prove the installed app survives a real offline half-day (4 h) with normal work in it, then syncs cleanly.
Run it against the **unpacked or installed build**, never `npm start`, in its **own data folder** so it cannot touch
other data.

## 0. Before you start (one time)
| Check | How | Why |
|---|---|---|
| **BitLocker / device encryption is ON** for the drive that holds the data folder | Settings > Privacy & security > Device encryption, or in an **admin** terminal: `manage-bde -status C:` (want "Protection On", "Percentage Encrypted: 100%"). Also note where the recovery key is saved. | The local database files are not encrypted by the app. Only the offline-login key is protected (Windows DPAPI). A lost or stolen PC with an unencrypted drive exposes every customer and price. |
| Windows is not about to update or reboot | Pause updates for the day | A reboot mid-test is a fair test of crash safety, but do it on purpose (step 6), not by accident. |
| Power: plugged in, sleep set to Never while plugged in | Settings > System > Power | A sleeping PC stops the clock that the 4-hour offline limit counts. |
| **Staging cloud, not production, for the reconnect step** | The cloud endpoints under `/api/sync` answer 404 until the cloud runs with `SYNC_CLOUD_ENABLED=1` and the sync tables exist there. That migration has not been promoted. Point `SYNC_CLOUD_URL` at a staging copy that has both. | Never test a first push on live data. |

## 1. Rebuild the UI with the real public values (they are fixed into the build)
PowerShell, from the repo root. Use the real Supabase project URL and the **anon (public)** key only:

    $env:SUPABASE_URL      = "https://<project>.supabase.co"
    $env:SUPABASE_ANON_KEY = "<public anon key>"
    node desktop/scripts/build-frontend.mjs

Then package (the URL below is the cloud API origin **without** `/api`, e.g. `https://staging.example.com`; the app adds `/api/sync/...`):

    cd desktop
    $env:SYNC_CLOUD_URL = "https://<staging-api-origin>"
    npm run dist:dir          # quick unpacked build, or: npm run dist:win for the installer

| Variable | Used by | Secret? |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | UI build (baked in) and `desktop-config.json` | No, public |
| `SYNC_CLOUD_URL` | `desktop-config.json` (the Sync button) | No |
| `AUTO_UPDATE`, `UPDATE_FEED_URL` | `desktop-config.json`, only if you want to test updates | No |
| `DESKTOP_VAULT_KEY`, `DESKTOP_CONTROL_TOKEN` | set by the app itself | **Yes. Never set by hand** |

Never put the Supabase **service-role** key anywhere in this. The app does not need it.

## 2. Start (online, 10 minutes)
1. Launch with an isolated data folder (a fresh folder per run):

       & "C:\Users\HP\SolarManagementSystem\desktop\release\win-unpacked\Solar Store.exe" --user-data-dir=C:\solar-test

2. Sign in **online** with the real account. This sets up offline sign-in and downloads the snapshot. Wait for it to finish.
3. Start the recorder in a second terminal and leave it running (it only reads):

       node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test

4. Note the starting numbers: `node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --once`
   (pending changes should be 0 and the lease blocks should show 40 numbers each).

## 3. Go offline (T+0)
1. Turn Wi-Fi/Ethernet **off** at the system level (airplane mode is fine). Do not unplug only the router: the PC must have no route at all.
2. Mark it: `node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --mark "offline start"`
3. The app must stay usable. Work normally for 4 hours, using the list below.

## 4. What to do while offline
| When | Do | Expect |
|---|---|---|
| T+0:05 | Create 3 documents of each kind you use (invoice, quote, purchase order, ...), a customer, a product, a payment | Numbers in order, no error, pending count in the monitor grows |
| T+0:30 | Receive a PO, adjust stock, cancel one document | Works, stock correct |
| T+1:00 | **Offline sign-in**: sign out, sign in again with no internet | Works. Fails only after 4 h offline (by design) |
| T+1:30 | Create documents until a block shows `remaining` 10 or less in the monitor | Refill is attempted and cannot succeed offline; numbers keep coming |
| T+2:00 | **Overflow**: keep creating one kind of document until its block is used up (40 numbers) | Next numbers carry a per-device prefix like `DA1B2C3-...` and never repeat. Note the prefix |
| T+2:30 | **Clean quit and relaunch**: close the window (a warning shows the unsynced count: choose Quit anyway), then launch again with the same `--user-data-dir` | Opens offline, nothing lost, counts unchanged. Monitor shows `starts` +1 only if the backend restarted by itself, so a launch counts as one |
| T+3:00 | **Crash test**: in Task Manager end `Solar Store.exe` (the main one) | Relaunch: it reuses or restarts the database cleanly, data intact |
| T+3:30 | Edit something you also edit in the cloud (a customer's phone, say) | This is the conflict you will check at step 5 |
| T+3:55 | Last look: do a normal sign-in with no internet | Works until the 4-hour limit, then asks for internet: that is the designed limit, note the exact time |

Mark each phase with `--mark` so the report shows them.

## 5. Reconnect (T+4:00)
1. Turn the network back on. Mark it: `--mark "online"`.
2. Wait about a minute: auto-sync runs on its own (debounced). If nothing happens, press **Sync** (manual fallback).
3. Expect: pending goes to 0, `SENT` grows by that amount, `PARKED` stays 0.
4. Open the **Conflicts** screen. The change from T+3:30 should be listed with the cloud's version beside yours. Resolve one with **Keep cloud** and one with **Retry** and confirm both behave.
5. Pull check: change something in the cloud (website), wait, confirm it shows up in the desktop app.
6. In the cloud, confirm the offline documents exist **once** each, with the same numbers, and the overflow numbers (with the device prefix) are not duplicated.

## 6. Final report
    node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --report

| Result | Meaning |
|---|---|
| `PASS` | Fine |
| `CHECK` | Look at it before calling the soak a pass (a backend or UI outage while the database was up, errors in `backend.log`, an open conflict, a PARKED change) |
| `INFO` | For your notes (sampling gaps while you closed the app on purpose are normal) |

The recorder already ignores the "SUPABASE_SERVICE_ROLE_KEY not set" line (the desktop never has that key). A "Neither SUPABASE_JWT_SECRET nor SUPABASE_URL is set" error means the Supabase values did not reach the app: fix `desktop-config.json` and start again.

## Pass criteria (all must hold)
- The app stayed usable for the whole 4 hours, with no manual restart needed except the planned ones.
- Every document made offline has a unique number; after the overflow the per-device prefix appears and never repeats.
- Quit and relaunch, and the forced crash, lost nothing.
- After reconnect: pending 0, PARKED 0, every document exists once in the cloud, the planted conflict was shown and both resolutions worked, and a cloud change was pulled down.
- Report shows no unexplained `CHECK`.

If something fails, keep `C:\solar-test` as it is (it holds the logs: `backend.log`, `frontend.log`, `soak-samples.jsonl`) and do not delete it.
