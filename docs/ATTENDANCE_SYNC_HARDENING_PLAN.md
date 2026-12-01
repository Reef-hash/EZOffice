# Attendance Sync Hardening Plan

Status: **Built and verified in the running app against synthetic data (2026-12-02)** — plan was written and committed
before any code, per the "document before build" rule (CLAUDE.md §5.6). See §9 for the outcome.

Branch: `feat/attendance-sync-hardening` (from `origin/main` at v0.9.2).
Next migration number: **0032** (origin/main is at 0031 — do not reuse 0027–0031).

---

## 1. Incident that triggered this

A client (build **v0.9.2** — auto-updated 0.7.4 → 0.8.0 → 0.9.2 on 26–27 Oct 2026, proven by
`main.log` updater lines and migrations 0030/0031 applied 2026-10-27 11:00; one ZKTeco unit at
192.168.1.201, 3 employees) reported:

- **30 Nov:** an employee on approved annual leave still had an attendance record.
- **27 & 28 Nov:** the same employee had **no** records although she punched.
- The client tried to fix it by deleting records. The deleted rows could not be
  investigated afterwards.

The client's database, WAL and `main.log` were copied (2026-12-01 ~16:00) and read
**read-only** from a scratch copy. Employee names are deliberately omitted here;
"employee 2" is the person in the report.

### 1.1 What the evidence proves

| Finding | Evidence |
| --- | --- |
| No device or manual punch exists for employee 2 on 27 & 28 Nov. | `attendance_logs` has nothing between 26 Nov 18:03 and 1 Dec 08:57 except manual row #251. |
| No row was deleted after 26 Nov. | `max(id)=286` and `sqlite_sequence.attendance_logs=286`; the only missing ids (3,4,10,21,23,108,163–166,169,177,257,281,282) are old or from 26 Nov. |
| The 30 Nov leave was entered **after** the 1 Dec 10:10 sync. | `leave_records` #6 created 2026-12-01T02:34Z (10:34 local). |
| Between sync #17 (26 Nov 19:10) and #18 (1 Dec 10:10) the device gained ~9 records but only **1** was inserted and the other ~8 were skipped with **no error**. | `device_sync_log`: inserted+skipped = 293 → 302. 8 ≈ 4 punches × 2 days. |
| It was not an unmapped device user. | Sync #18 `errors_json` is NULL. "Device user 1" appears only in sync #19 (1 Dec 15:57). |
| Manual row #251 is a typo: OUT `2026-11-29 18:00`, meant `2026-10-29`. | Created 26 Nov; sits among 29 Oct backfills; still present, orphan OUT. |
| Both employees have **zero** device punches 27 Oct – 9 Nov, yet the device kept recording: its record total rose **141 → 228 (+87)** between the 27 Oct 11:35 and 11 Nov 12:09 syncs while only **2** rows were inserted. ≈ 2 employees × 4 punches × 10 days. | `device_sync_log` totals (inserted + skipped); the next real device punch is stamped 10 Nov 07:55. The client typed 36 manual rows on 26 Nov to cover it. |
| So the 27/28 Nov loss is the **second episode** of the same signature (device total grows, almost nothing inserted, no error), not a one-off. | Episode 1: +87 records / 2 inserted. Episode 2: +9 records / 1 inserted (26 Nov → 1 Dec). |
| The purge/"skip-range" theory does not explain episode 1. | No purge could have preceded the 11 Nov sync: the only delete evidence is from 26 Nov. |

### 1.2 What is NOT proven

The root cause is **unconfirmed**. Candidates, strongest first:

1. **The device stamped those punches with a wrong (older) date** — e.g. its clock reset after a
   power loss — and the watermark filter then dropped them as "already synced". Fits both
   episodes, and fits the client's clock being correct *now* (it was fixed later; episode 1 ends
   when real stamps resume on 10 Nov). **Predicts** the dropped punches carry old/odd timestamps
   and that the new lost-punch list (§4.3) will show them.
2. The device never stored them. Cannot explain +87 / +9 growth in the device record total.
3. A bulk purge with `skip-range` advanced the watermark past them. Cannot explain episode 1
   (no purge existed yet). Weakened for episode 2 as well: the client also used "Sync from"
   and still got nothing — *if* that date was ≤ 27 Nov, which was never recorded.

Note the Oct–Nov device batches also contain odd stamps (e.g. 2026-10-05T22:01 and
2026-10-26T22:47 inserted on 27 Oct) — consistent with an unreliable device clock.

The fact that we **cannot tell these apart from the database** is the real defect.
This plan fixes that, not a specific guessed cause.

---

## 2. Design weaknesses found (the actual problem)

| # | Weakness | Where |
| --- | --- | --- |
| W1 | `device_sync_log.skipped` lumps six different reasons into one number. | `syncFromDeviceEthernet` (`attendance.ts`) |
| W2 | A punch with `timestamp <= device_last_synced_at` is discarded silently and forever, even if no matching row exists in the DB (late-arriving or back-dated punch). | same, watermark filter |
| W3 | `purgeAttendanceLogs(... 'skip-range')` advances the watermark even when it deleted 0 rows. | `attendance.ts` |
| W4 | `audit_log` only ever records login/logout. Deleting a log, bulk purge and "Sync from" leave no trace, and deleted rows are unrecoverable. | `admin.ts` / IPC handlers |
| W5 | Manual log creation accepts any timestamp, including the future (row #251). | `createManualLog` |
| W6 | The "Sync from" date used is not recorded, so a later investigation cannot know whether the watermark was bypassed. | `device_sync_log` |

---

## 3. Scope

### In scope (this change)

- **A. Audit trail for destructive actions** (W4, W6)
- **B. Sync log records *why* punches were skipped** (W1, W6)
- **C. Warning for punches that look lost** (W2)
- **D. Reject future-dated manual logs** (W5)

### Deferred (needs a decision — see §8)

- **E. Stop using the watermark as a correctness filter** (look-back window; changes
  purge semantics — W2, W3).
- **F. "On leave" badge on punches that fall on approved leave days.** The processing
  engine's behaviour for leave + punch on the same day has not been verified; do not
  guess.

---

## 4. Design

### 4.1 Migration `0032_sync_diagnostics.sql` (additive only)

Plain `ALTER TABLE … ADD COLUMN` — no table recreate (see the 0.2.9/0.2.10 incidents
in CLAUDE.md §7: never `SELECT *` into a recreated table, never DROP a parent with
child rows). `audit_log` is **not** touched: its `CHECK(action IN (...))` is reused as-is
(see 4.2) because widening a CHECK means recreating the table.

`device_sync_log` gains:

| Column | Type | Meaning |
| --- | --- | --- |
| `skip_breakdown_json` | TEXT | `{"beforeWatermark":n,"noUserId":n,"unparseable":n,"unmapped":n,"debounced":n,"duplicate":n}` |
| `device_total` | INTEGER | records the device returned this run |
| `oldest_device_punch` / `newest_device_punch` | TEXT | min/max parsed timestamp seen |
| `sync_from_override` | TEXT | the "Sync from" cutoff used, NULL if none |
| `watermark_before` / `watermark_after` | TEXT | stored watermark at start / end |
| `unseen_before_watermark_json` | TEXT | up to 20 `{employeeId,timestamp}` that were dropped by the watermark **and** have no matching row (±60 s) in the DB |
| `unseen_before_watermark_count` | INTEGER | total of the above (not capped) |

Old rows keep NULLs. Nothing reads these columns as required.

### 4.2 Audit trail (A)

`audit_log.action` CHECK allows only `create|update|delete|login|logout`. Reuse them:

| Event | action | table_name | record_id | details (JSON) |
| --- | --- | --- | --- | --- |
| Delete one log | `delete` | `attendance_logs` | log id | `{kind:"single_delete", row:{…full row…}}` |
| Bulk purge | `delete` | `attendance_logs` | NULL | `{kind:"bulk_purge", dateFrom, dateTo, source, resyncMode, watermarkBefore, watermarkAfter, deleted, rows:[…]}` |
| Device sync | `create` | `device_sync_log` | sync log id | `{kind:"device_sync", syncFromOverride, inserted, skipped}` |

The **row snapshot is the point**: it is what makes a deleted record investigable.

Who is the actor? `audit_log.admin_id` is `NOT NULL` and IPC handlers currently do not
know who is logged in (the session lives in the renderer). New
`electron/services/auditContext.ts`:

- main-process holder of the acting admin id, set by `admin:login` and
  `admin:validateSession`, cleared by `admin:logout`;
- `resolveActingAdminId(db)`: holder → else the single active admin (this app is
  single-admin per installation) → else throw "cannot attribute this action — log in again".

Services stay free of hidden globals (CLAUDE.md §4): IPC resolves the id and passes
`actorAdminId` into the service; the **service writes the audit row inside the same
transaction as the mutation**, so a delete cannot succeed without its audit row and
vice versa.

### 4.3 Sync diagnostics (B, C)

In `syncFromDeviceEthernet`, replace the single `skipped++` counter with a typed
`SkipBreakdown` object; `skipped` stays as the sum (UI/back-compat). `assignDevicePunchTypes`
already returns `duplicates` — surfaced as `duplicate`.

For (C): while filtering, each punch dropped by the watermark whose employee is mapped is
checked with the same ±60 s `dedupStmt` rule. If **no** row exists, it is "unseen".
This runs on a few hundred rows at most. It is read-only and never inserts — recovering
those punches stays a deliberate admin action ("Sync from"). A purge made on purpose will
also show up here; the UI wording says so rather than hiding it.

`DeviceSettingsPage` shows, under the last-sync card: the breakdown, the oldest/newest
device punch, and — if `unseen_before_watermark_count > 0` — a warning listing them with
the instruction to re-run with *Sync from* set to the earliest listed date.

### 4.4 Future-dated manual logs (D)

`createManualLog` and `updateAttendanceLog` throw if `timestamp` is later than
`now + 5 min` (tolerance for the PC/device clock difference). `clockIn`/`clockOut` are
untouched — they stamp `now` themselves. The message names the value entered and today's
date, because the original mistake was a one-character month typo.

---

## 5. Compatibility & risk

- Additive migration; app works with old rows unchanged.
- Audit writes are inside the mutation transaction: if the audit insert fails the mutation
  rolls back (deliberate — no unaudited destructive action).
- Risk: an installation with **no** admin user cannot delete logs. Acceptable — the app
  forces admin signup on first launch.
- No change to payroll, processing engine, EPF/SOCSO or any money path.

---

## 6. Tests required

Service-level, in-memory SQLite, same pattern as `attendanceAlternation.test.ts`:

1. Sync breakdown counts each skip reason separately and sums to `skipped`.
2. A watermark-dropped punch with **no** matching row is reported as unseen; one with a
   matching row (±60 s) is not.
3. `sync_from_override`, `watermark_before/after` are persisted.
4. Single delete writes an audit row containing the full row snapshot, in the same
   transaction; a failing audit insert leaves the log undeleted.
5. Bulk purge audit row records range, source, resync mode, watermark before/after and all
   deleted rows; purging 0 rows still records the watermark change.
6. Manual create/update with a future timestamp is rejected; a timestamp ≤ now + 5 min is
   accepted; the error names the entered value.
7. `resolveActingAdminId`: session value wins; falls back to the single active admin;
   throws with 0 or >1 candidates and no session.

The device transport (`zkteco-js`) is not mockable cheaply (see existing comment on
`assignDevicePunchTypes`); extract the pure classification step so tests do not need it.

---

## 7. Verification before calling it done

- `npm run typecheck`, `npm run build`, `npm test` clean.
- Fresh-DB migration 0001→0032 **and** a populated upgrade (copy of a real-shaped DB with
  device_sync_log rows) applies 0032 without touching existing rows.
- Launch the packaged/dev app and click: delete a log → appears in Audit Log with its
  snapshot; bulk purge preview + confirm → audit row; Sync Now → breakdown card renders;
  manual log dated in the future → rejected. (Launching pops a window — confirm with the
  project owner first, per the standing rule.)

---

## 8. Decisions needed before the deferred items

**E — watermark look-back.** Dedup already makes a sync idempotent and the device holds
~300 records, so the watermark is only an optimisation. Re-reading the last N days each
sync would catch back-dated/late punches automatically. Blocker: `skip-range` purge relies
on the watermark to *not* re-pull a purged range. A correct fix needs an explicit
"ignored ranges" table instead of overloading the watermark. Decide: build that, or keep
the watermark and rely on warning C.

**F — on-leave badge.** Partly exists already: `attendanceExceptions.ts` computes a `punch_on_leave`
exception (Attendance → Exceptions tab). Decide whether a badge on the Logs tab is still wanted;
read Stage 9 of `attendanceProcessor.ts` first to confirm what payroll does with leave + punches.

**Pending from the client:** the date entered in "Sync from", and what the device's own
Attendance Search shows for user 22 on 27–30 Nov (and 27 Oct – 9 Nov). These settle §1.2 and
are independent of this change. The lost-punch list shipped here should answer it after one sync
on the client's PC.

---

## 9. Outcome

### Shipped (A, B, C, D from §3)

- **Migration `0032_sync_diagnostics.sql`** — nine nullable columns on `device_sync_log`. Applied cleanly to
  a copy of the real client database (33 migrations already applied, 271 attendance rows and 19 sync
  rows unchanged, 0 foreign-key violations); old sync rows read back as NULL.
- **`ingestDeviceRecords()`** extracted from `syncFromDeviceEthernet()` (transport only now) so the
  decision logic is testable without a device. Behaviour is unchanged except: skips are counted per
  reason, `device_sync_log` stores the diagnostics, watermark-dropped punches with no matching row are
  reported (never inserted), and the run writes an audit row atomically with the watermark update and
  log row. An empty device response now also writes a log row (previously returned silently).
- **`makePunchNearChecker()`** — one shared ±60 s definition of "already present", used by both dedup and
  lost-punch detection so they cannot disagree.
- **`auditTrail.ts`** — `recordAudit`, `resolveActingAdminId` (session → single active admin → refuse),
  `setActingAdminId` set by `admin:login` / `admin:validateSession` and cleared by `admin:logout`.
- **Audit rows with full snapshots** for single delete, bulk purge (incl. a purge that deletes 0 rows but
  moves the watermark) and device sync, each written in the same transaction as the action. A failed
  audit insert rolls the delete back (tested).
- **Future-dated manual punches rejected** (> now + 5 min) on create and on timestamp edits.
- **UI:** `SyncDiagnostics.tsx` on Device Settings (breakdown by reason, device total/oldest/newest, "Sync
  from" used, lost-punch warning with the exact earliest date to re-sync from); Audit Log rows now
  describe the action in words and open a modal with the full JSON snapshot.
- **Fixed on the way:** Audit Log timestamps were read as local time although SQLite writes UTC, putting
  every entry 8 h off in Malaysia (`parseAuditTimestamp`).

### Differences from the plan

- **Signature changes:** `deleteAttendanceLog`, `purgeAttendanceLogs` and `syncFromDeviceEthernet` now
  require `actorAdminId`; `purgeAttendanceLogs`'s `resyncMode` lost its default (the only caller always passes it).
- **Client version was wrong in the first draft** (said v0.7.4; it is v0.9.2) and the root-cause analysis
  was strengthened by a second episode found in the sync totals (§1.1). Both corrected above.
- **F (on-leave badge) is partly already built** — `punch_on_leave` exception exists.

### Verification

- `npm run typecheck` clean (both tsconfigs); `npm run build` clean (all bundles).
- `npm test`: **230/230** (the 210 pre-existing plus 18 in `attendanceSyncDiagnostics.test.ts` and 2 in
  `migration0032.test.ts`; one pre-existing test updated for the new `actorAdminId` argument). Run through
  Electron's Node because the installed `better-sqlite3` is built for Electron's ABI.
- A mutation check (breaking the duplicate counter) made the breakdown test fail, so the new tests do
  detect regressions.

### Verified in the running app

Launched the real Electron app (built output, isolated `--user-data-dir`, isolated seeded dev DB — never
client data) and drove it with Playwright from a scratch folder (nothing added to the repo):

- Login → Attendance → Device Settings: the diagnostics card renders (device total/oldest/newest, skipped by
  reason, lost-punch warning naming the employee, and the re-sync date). Screenshot inspected.
- A manual punch dated tomorrow is rejected through the real IPC with the readable message.
- Deleting a log through the real IPC removes it and produces an audit row that the Audit Log page describes
  in words; clicking it opens the full JSON snapshot. Screenshot inspected.
- A bulk purge over a range with **0 rows** moved the sync watermark `null → 2026-11-30T23:59:59` and is
  audited — a live demonstration of weakness W3 (§2), and now visible instead of silent.

### NOT verified

- Not clicked through the UI buttons for single delete / bulk purge (both were called through the real IPC,
  which exercises the same service code and actor resolution). The Remember-me session-restore path that
  feeds `setActingAdminId` via `admin:validateSession` was not exercised.
- Ingest was not run against a live ZKTeco device — only against synthetic device records. The
  transport (`zkteco-js`) is unchanged.
- The root cause of the client's missing punches is still **unconfirmed**; this change makes it
  diagnosable on the next sync, it does not recover the lost punches.

### Rollout

1. Release a build containing this change to the client.
2. Have them press **Sync Now** once with no "Sync from". Read the lost-punch list: odd/old timestamps
   confirm the device-clock theory (§1.2 #1); an empty list with a large `beforeWatermark` count points
   elsewhere.
3. Do **not** run "Sync from" over 27 Oct – 4 Nov blindly: the client typed manual logs there and the device
   punches would be inserted alongside them as duplicates (dedup only matches within ±60 s).
