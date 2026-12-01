// Attendance service — business logic for attendance_logs.
// All functions take `db` as the first argument (testable, no hidden global).
// All queries use prepared statements.
// Alternation validation is shared across clockIn/clockOut/createManualLog.

import type Database from 'better-sqlite3'
import type {
  AttendanceLog,
  Shift,
  LeaveRecord,
  LeaveBalance,
  LeaveEntitlement,
  LeaveEntitlementRow,
  LateReportRow,
  BreakReportRow,
  ClockValidationResult,
  AttendanceMonthlyCalendar,
  AttendanceSummaryDay,
  DeviceSyncResult,
  SkipBreakdown,
  UnseenPunch,
} from '../../src/shared/types/entities'
import type {
  CreateAttendanceLogInput,
  UpdateAttendanceLogInput,
  CreateShiftInput,
  UpdateShiftInput,
  CreateLeaveRequestInput,
  UpsertLeaveEntitlementInput,
  AttendanceLogPurgeSource,
} from '../../src/shared/types/inputs'
import { recordAudit } from './auditTrail'

/**
 * How far ahead of "now" a manually entered punch may be dated. Covers a PC clock a few
 * minutes ahead of the device's; anything beyond is almost certainly a typo (an admin
 * once entered 2026-11-29 meaning 2026-10-29 and the orphan OUT sat in the data for weeks).
 */
const FUTURE_PUNCH_TOLERANCE_MINUTES = 5

/** Max "possibly lost" punches stored in device_sync_log (the count itself is never capped). */
const MAX_UNSEEN_PUNCHES_STORED = 20

// ── Phase 6: Period Lock Guard ───────────────────────────

/**
 * Throws if the given date falls within a closed payroll period.
 * Attendance logs in closed periods are immutable — admins must
 * re-open the period to edit them.
 */
function guardClosedPeriod(db: Database.Database, date: string): void {
  const closed = db.prepare(`
    SELECT COUNT(*) AS cnt FROM payroll_periods
    WHERE status = 'closed' AND start_date <= ? AND end_date >= ?
  `).get(date, date) as { cnt: number }
  if (closed.cnt > 0) {
    throw new Error(
      `Cannot modify attendance logs on ${date}: this date is within a closed payroll period. ` +
      'Go to Payroll → Payroll Periods and re-open the period first.',
    )
  }
}

/**
 * Range variant of guardClosedPeriod — throws if any closed payroll period
 * overlaps [dateFrom, dateTo]. Used by the bulk purge below, which acts on a
 * range rather than a single log's date.
 */
function guardClosedPeriodRange(db: Database.Database, dateFrom: string, dateTo: string): void {
  const closed = db.prepare(`
    SELECT COUNT(*) AS cnt FROM payroll_periods
    WHERE status = 'closed' AND start_date <= ? AND end_date >= ?
  `).get(dateTo, dateFrom) as { cnt: number }
  if (closed.cnt > 0) {
    throw new Error(
      `Cannot delete attendance logs between ${dateFrom} and ${dateTo}: this range overlaps a closed payroll period. ` +
      'Go to Payroll → Payroll Periods and re-open the period first.',
    )
  }
}

// ── Shared helpers ───────────────────────────────────────

/**
 * Returns the current local time as a naive ISO 8601 string (no timezone suffix).
 * SQLite's date() interprets these as-is, matching how datetime-local form inputs
 * produce timestamps. Using new Date().toISOString() would produce a UTC "Z" string,
 * which causes date-bucket errors for users in non-UTC timezones (e.g. MYT = UTC+8).
 */
function nowLocalISO(offsetMinutes = 0): string {
  const d = new Date(Date.now() + offsetMinutes * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Rejects a manually entered/edited punch dated in the future. Names the value entered
 * and today's date because the failure it guards against is a one-character typo.
 * Compared as naive local ISO strings, the same representation the column stores.
 */
function assertNotFuture(timestamp: string): void {
  const limit = nowLocalISO(FUTURE_PUNCH_TOLERANCE_MINUTES)
  if (timestamp > limit) {
    throw new Error(
      `Cannot record a punch at ${timestamp}: that is in the future (now is ${nowLocalISO()}). ` +
      'Check the date — a wrong month or day is the usual cause.',
    )
  }
}

/** Queries a single AttendanceLog, joining employees + shifts for display fields. */
function queryById(db: Database.Database, id: number): AttendanceLog | null {
  const row = db.prepare(`
    SELECT
      a.id, a.employee_id, e.name AS employee_name,
      a.type, a.timestamp, a.source, a.device_id, a.note,
      a.shift_id, s.name AS shift_name, a.status,
      a.created_at, a.updated_at
    FROM attendance_logs a
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.id = ?
  `).get(id) as AttendanceLog | undefined
  return row ?? null
}

/**
 * Returns the punch immediately BEFORE the given timestamp for an employee
 * (strictly earlier), or null if none exists. `excludeId` omits a specific row —
 * used when re-validating an existing log against its neighbors during an edit.
 *
 * This is deliberately distinct from getLastLogForEmployee(), which always returns
 * the globally most recent punch — correct for "what's the employee's current
 * status right now" (Quick Clock panel), but wrong for validating a punch being
 * inserted at an arbitrary point in the past (manual backfill). Alternation must be
 * checked against the neighbor at the INSERTION POINT, not the global latest row.
 */
function getPrecedingLog(
  db: Database.Database,
  employeeId: number,
  timestamp: string,
  excludeId?: number,
): AttendanceLog | null {
  const row = db.prepare(`
    SELECT
      a.id, a.employee_id, e.name AS employee_name,
      a.type, a.timestamp, a.source, a.device_id, a.note,
      a.shift_id, s.name AS shift_name, a.status,
      a.created_at, a.updated_at
    FROM attendance_logs a
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.employee_id = ? AND a.timestamp < ? AND (@excludeId IS NULL OR a.id != @excludeId)
    ORDER BY a.timestamp DESC
    LIMIT 1
  `).get(employeeId, timestamp, { excludeId: excludeId ?? null }) as AttendanceLog | undefined
  return row ?? null
}

/**
 * Returns the punch immediately AFTER the given timestamp for an employee
 * (strictly later), or null if none exists. See getPrecedingLog() for why this
 * point-in-time lookup exists separately from getLastLogForEmployee().
 */
function getFollowingLog(
  db: Database.Database,
  employeeId: number,
  timestamp: string,
  excludeId?: number,
): AttendanceLog | null {
  const row = db.prepare(`
    SELECT
      a.id, a.employee_id, e.name AS employee_name,
      a.type, a.timestamp, a.source, a.device_id, a.note,
      a.shift_id, s.name AS shift_name, a.status,
      a.created_at, a.updated_at
    FROM attendance_logs a
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.employee_id = ? AND a.timestamp > ? AND (@excludeId IS NULL OR a.id != @excludeId)
    ORDER BY a.timestamp ASC
    LIMIT 1
  `).get(employeeId, timestamp, { excludeId: excludeId ?? null }) as AttendanceLog | undefined
  return row ?? null
}

/**
 * Shared alternation check: an employee's punches must strictly alternate
 * (IN → OUT → IN → ...). Checked against the neighbors of `timestamp` — the
 * preceding punch and (optionally) the following punch — so that inserting a
 * punch anywhere in the past (manual backfill, e.g. filling in days 1-13 of a
 * month after device sync already populated days 14 onward) is validated
 * against what actually comes immediately before/after it, not against
 * whatever happens to be the globally most recent row.
 *
 * `checkFollowing` (default true) guards the far side too — inserting into the
 * middle of an existing timeline must not silently create two consecutive
 * punches of the same type on the other side. This is safe and desirable for
 * clockIn/clockOut (a future-dated log already existing would itself be an
 * anomaly) and updateAttendanceLog (editing one row of an otherwise-settled
 * timeline). It must be turned OFF for createManualLog: a multi-day backfill is
 * filled in one punch at a time, so a "following" row that hasn't been bridged
 * yet (e.g. day 14's device-synced IN, while still filling day 1-13) is an
 * expected transient state, not an error — see the 2026-07-15 decision log
 * entry. Any real gap left after backfill (e.g. an admin who never adds day
 * 13's OUT) is still caught by computeAttendanceExceptions()'s missing_punch
 * check (odd punch count per day), which gates payroll before it can run.
 *
 * `excludeId` lets updateAttendanceLog re-validate a log against its neighbors
 * without matching against itself.
 */
function assertAlternation(
  db: Database.Database,
  employeeId: number,
  newType: 'in' | 'out',
  timestamp: string,
  options?: { excludeId?: number; checkFollowing?: boolean },
): void {
  const excludeId = options?.excludeId
  const checkFollowing = options?.checkFollowing ?? true

  const preceding = getPrecedingLog(db, employeeId, timestamp, excludeId)

  if (newType === 'in' && preceding && preceding.type === 'in') {
    throw new Error(
      `Employee ${employeeId} already has an IN punch at ${preceding.timestamp} with no OUT ` +
      `logged before ${timestamp}. Insert or fix the OUT punch in between first.`,
    )
  }

  if (newType === 'out' && (!preceding || preceding.type === 'out')) {
    const reason = preceding
      ? `the preceding punch at ${preceding.timestamp} is also OUT`
      : `there is no prior IN punch before ${timestamp}`
    throw new Error(
      `Cannot record OUT at ${timestamp} for employee ${employeeId}: ${reason}. ` +
      'Clock in before clocking out.',
    )
  }

  if (!checkFollowing) return

  const following = getFollowingLog(db, employeeId, timestamp, excludeId)
  if (following && following.type === newType) {
    throw new Error(
      `Cannot record ${newType.toUpperCase()} at ${timestamp} for employee ${employeeId}: ` +
      `the next existing punch at ${following.timestamp} is also ${newType.toUpperCase()}. ` +
      'Inserting here would break alternation going forward — fix or remove that punch first.',
    )
  }
}

// ── Phase C: Shift + late-detection helpers ──────────────

/**
 * Returns the shift assigned to an employee, or null if none.
 * Used to snapshot shift_id onto clock-in rows and to evaluate lateness.
 */
function getEmployeeShift(db: Database.Database, employeeId: number): Shift | null {
  const row = db.prepare(`
    SELECT s.*
    FROM shifts s
    JOIN employees e ON e.shift_id = s.id
    WHERE e.id = ?
  `).get(employeeId) as Shift | undefined
  return row ?? null
}

/**
 * Returns the configured late-tolerance grace period (minutes) from payroll_settings.
 * Falls back to 15 if the row is somehow missing — the migration seeds 15.
 */
function getGracePeriodMinutes(db: Database.Database): number {
  const row = db.prepare('SELECT grace_period_minutes FROM payroll_settings WHERE id = 1').get() as
    | { grace_period_minutes: number }
    | undefined
  const grace = row?.grace_period_minutes ?? 15
  return grace
}

/**
 * Computes how many minutes after shift start a clock-in timestamp falls.
 * Handles night shifts that cross midnight (e.g. 22:00→06:00) by treating the
 * shift start as belonging to the punch's calendar day, then comparing times.
 * Returns 0 if the punch is on or before the shift start + grace period.
 */
function computeMinutesLate(shift: Shift, punchTimestamp: string, graceMinutes: number): number {
  // punchTimestamp is "YYYY-MM-DDTHH:MM:SS" (naive local). Extract the time portion.
  const punchTime = punchTimestamp.slice(11, 16) // "HH:MM"
  const shiftStart = shift.start_time // "HH:MM"

  // For night shifts (start > end, e.g. 22:00→06:00), a punch at 22:30 is 30 min late,
  // a punch at 21:50 is "early" (before shift) → 0 minutes late.
  // For day shifts (start < end), straightforward comparison.
  const minutesLateRaw = minutesBetween(shiftStart, punchTime)
  // Negative = punched before shift start (early) → not late
  return Math.max(0, minutesLateRaw - graceMinutes)
}

/** Returns minutes between two "HH:MM" strings (b - a), can be negative. */
function minutesBetween(a: string, b: string): number {
  const [ah, am] = a.split(':').map(Number)
  const [bh, bm] = b.split(':').map(Number)
  return (bh * 60 + bm) - (ah * 60 + am)
}

/**
 * Determines the attendance status for a clock-in punch.
 * Only meaningful for 'in' punches (clock-out doesn't have a lateness concept).
 * Returns 'on-time' or 'late'. 'absent' is set by the summary/report layer for
 * whole days with no IN punch; 'excused-late' is set by the excuseLate admin action.
 */
function computeClockInStatus(
  db: Database.Database,
  shift: Shift | null,
  punchTimestamp: string,
): 'on-time' | 'late' {
  if (!shift) {
    return 'on-time' // no assigned shift → no lateness rule
  }
  const grace = getGracePeriodMinutes(db)
  const minutesLate = computeMinutesLate(shift, punchTimestamp, grace)
  return minutesLate > 0 ? 'late' : 'on-time'
}

/**
 * Public validation used by the Quick Clock panel to warn the admin *before* committing
 * a clock-in. Returns whether the punch would be on-time, the minutes late, and a
 * human-readable alert message (null when on-time).
 */
export function validateClockAgainstShift(
  db: Database.Database,
  employeeId: number,
  timestamp: string,
): ClockValidationResult {
  const shift = getEmployeeShift(db, employeeId)
  if (!shift) {
    return { onTime: true, minutesLate: 0, alertMessage: null }
  }
  const grace = getGracePeriodMinutes(db)
  const minutesLate = computeMinutesLate(shift, timestamp, grace)
  if (minutesLate <= 0) {
    return { onTime: true, minutesLate: 0, alertMessage: null }
  }
  return {
    onTime: false,
    minutesLate,
    alertMessage: `Late by ${minutesLate} min (shift ${shift.name} starts at ${shift.start_time}, grace ${grace} min).`,
  }
}

// ── Query functions ──────────────────────────────────────

export function listAttendanceLogs(
  db: Database.Database,
  filters?: { employeeId?: number; dateFrom?: string; dateTo?: string },
): AttendanceLog[] {
  const conditions: string[] = []
  const params: Record<string, unknown> = {}

  if (filters?.employeeId) {
    conditions.push('a.employee_id = @employeeId')
    params.employeeId = filters.employeeId
  }
  if (filters?.dateFrom) {
    conditions.push('date(a.timestamp) >= @dateFrom')
    params.dateFrom = filters.dateFrom
  }
  if (filters?.dateTo) {
    conditions.push('date(a.timestamp) <= @dateTo')
    params.dateTo = filters.dateTo
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  return db.prepare(`
    SELECT
      a.id, a.employee_id, e.name AS employee_name,
      a.type, a.timestamp, a.source, a.device_id, a.note,
      a.shift_id, s.name AS shift_name, a.status,
      a.created_at, a.updated_at
    FROM attendance_logs a
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    ${where}
    ORDER BY a.timestamp DESC
  `).all(params) as AttendanceLog[]
}

/**
 * Returns active employees whose current salary structure needs attendance
 * tracking — i.e., NOT commission-only, and NOT a fixed monthly salary with
 * attendance_required = 0. A monthly employee with attendance_required = 1
 * (migration 0022) DOES need to clock in/out, since their basic is gated on
 * actually meeting the shift's required hours. Used by the Quick Clock panel
 * (docs/COMMISSION_PAYROLL_PLAN.md, CLAUDE.md 2026-08-27 "attendance_required").
 */
export function listAttendanceEligibleEmployees(
  db: Database.Database,
): Array<{ id: number; name: string; employee_code: string }> {
  return db.prepare(`
    SELECT e.id, e.name, e.employee_code FROM employees e
    WHERE e.status = 'active'
      AND (
        NOT EXISTS (SELECT 1 FROM salary_structures ss WHERE ss.employee_id = e.id)
        OR
        NOT EXISTS (
          SELECT 1 FROM salary_structures ss2
          WHERE ss2.employee_id = e.id
            AND ss2.effective_from = (
              SELECT MAX(ss3.effective_from) FROM salary_structures ss3 WHERE ss3.employee_id = e.id
            )
            AND (
              ss2.rate_type = 'commission_only'
              OR (ss2.rate_type = 'monthly' AND ss2.attendance_required = 0)
            )
        )
      )
    ORDER BY e.name ASC
  `).all() as Array<{ id: number; name: string; employee_code: string }>
}

export function getAttendanceLogById(db: Database.Database, id: number): AttendanceLog | null {
  return queryById(db, id)
}

export function getLastLogForEmployee(
  db: Database.Database,
  employeeId: number,
): AttendanceLog | null {
  const row = db.prepare(`
    SELECT
      a.id, a.employee_id, e.name AS employee_name,
      a.type, a.timestamp, a.source, a.device_id, a.note,
      a.shift_id, s.name AS shift_name, a.status,
      a.created_at, a.updated_at
    FROM attendance_logs a
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.employee_id = ?
    ORDER BY a.timestamp DESC
    LIMIT 1
  `).get(employeeId) as AttendanceLog | undefined
  return row ?? null
}

// ── Clock In / Clock Out ─────────────────────────────────

export function clockIn(
  db: Database.Database,
  employeeId: number,
  timestamp?: string,
): AttendanceLog {
  const ts = timestamp ?? nowLocalISO()
  assertAlternation(db, employeeId, 'in', ts)

  const now = new Date().toISOString()

  // Phase C: snapshot the employee's assigned shift and compute lateness at clock-in.
  const shift = getEmployeeShift(db, employeeId)
  const status = computeClockInStatus(db, shift, ts)

  const result = db.prepare(`
    INSERT INTO attendance_logs (employee_id, type, timestamp, source, shift_id, status, created_at, updated_at)
    VALUES (@employee_id, 'in', @timestamp, 'manual', @shift_id, @status, @created_at, @updated_at)
  `).run({
    employee_id: employeeId,
    timestamp: ts,
    shift_id: shift?.id ?? null,
    status,
    created_at: now,
    updated_at: now,
  })

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return queryById(db, result.lastInsertRowid as number)!
}

export function clockOut(
  db: Database.Database,
  employeeId: number,
  timestamp?: string,
): AttendanceLog {
  const ts = timestamp ?? nowLocalISO()
  assertAlternation(db, employeeId, 'out', ts)

  const now = new Date().toISOString()

  // Phase C: snapshot the shift_id on clock-out too (for audit parity with clock-in).
  // Status stays 'on-time' for OUT punches — lateness is an IN-only concept.
  const shift = getEmployeeShift(db, employeeId)

  const result = db.prepare(`
    INSERT INTO attendance_logs (employee_id, type, timestamp, source, shift_id, status, created_at, updated_at)
    VALUES (@employee_id, 'out', @timestamp, 'manual', @shift_id, 'on-time', @created_at, @updated_at)
  `).run({
    employee_id: employeeId,
    timestamp: ts,
    shift_id: shift?.id ?? null,
    created_at: now,
    updated_at: now,
  })

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return queryById(db, result.lastInsertRowid as number)!
}

// ── Manual CRUD (admin backfill / edit / delete) ─────────

export function createManualLog(
  db: Database.Database,
  input: CreateAttendanceLogInput,
): AttendanceLog {
  assertNotFuture(input.timestamp)

  // Phase 6: block backfilling into a closed payroll period — same rule as
  // update/delete. Without this, manual backfill could silently bypass the lock.
  guardClosedPeriod(db, input.timestamp.slice(0, 10))

  // Alternation check applies to manual inserts too — same invariant, but checked
  // against the neighbors of input.timestamp, not the globally latest punch (see
  // assertAlternation's docstring — this is what makes backfilling earlier dates
  // after device-synced/later data already exists work correctly).
  assertAlternation(db, input.employee_id, input.type, input.timestamp, { checkFollowing: false })

  const now = new Date().toISOString()

  // Phase C: snapshot shift + compute status for manual IN punches (admin backfill).
  const shift = getEmployeeShift(db, input.employee_id)
  const status: 'on-time' | 'late' =
    input.type === 'in' ? computeClockInStatus(db, shift, input.timestamp) : 'on-time'

  const result = db.prepare(`
    INSERT INTO attendance_logs (employee_id, type, timestamp, source, note, shift_id, status, created_at, updated_at)
    VALUES (@employee_id, @type, @timestamp, 'manual', @note, @shift_id, @status, @created_at, @updated_at)
  `).run({
    employee_id: input.employee_id,
    type: input.type,
    timestamp: input.timestamp,
    note: input.note ?? null,
    shift_id: shift?.id ?? null,
    status,
    created_at: now,
    updated_at: now,
  })

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return queryById(db, result.lastInsertRowid as number)!
}

export function updateAttendanceLog(
  db: Database.Database,
  id: number,
  input: UpdateAttendanceLogInput,
): AttendanceLog {
  const existing = queryById(db, id)
  if (!existing) {
    throw new Error(`Attendance log with id ${id} not found`)
  }

  // Only when the timestamp itself is being changed — editing the note of a row that
  // already exists must not be blocked by its (already stored) date.
  if (input.timestamp !== undefined) assertNotFuture(input.timestamp)

  // Phase 6: Block edits to logs in closed payroll periods
  guardClosedPeriod(db, existing.timestamp.slice(0, 10))

  const newType = input.type ?? existing.type
  const newEmployeeId = input.employee_id ?? existing.employee_id
  const newTimestamp = input.timestamp ?? existing.timestamp

  // If the edit moves the timestamp to a different date, the destination date
  // must also not fall inside a closed period — otherwise a closed period could
  // be bypassed by editing a log's date into it instead of creating a new one.
  if (input.timestamp !== undefined && newTimestamp.slice(0, 10) !== existing.timestamp.slice(0, 10)) {
    guardClosedPeriod(db, newTimestamp.slice(0, 10))
  }

  // Re-check alternation whenever type, employee, or timestamp changed — any of
  // these can move this log relative to its neighbors. Shares the same
  // preceding+following check as createManualLog/clockIn/clockOut (excluding this
  // row's own id so it doesn't compare against itself).
  if (input.type !== undefined || input.employee_id !== undefined || input.timestamp !== undefined) {
    assertAlternation(db, newEmployeeId, newType, newTimestamp, { excludeId: id })
  }

  const now = new Date().toISOString()

  // Phase C: re-snapshot shift_id and recompute status if the employee or timestamp
  // changed. If only the note is being edited, leave shift_id/status untouched.
  let newShiftId = existing.shift_id
  let newStatus = existing.status
  if (input.employee_id !== undefined || input.timestamp !== undefined) {
    const shift = getEmployeeShift(db, newEmployeeId)
    newShiftId = shift?.id ?? null
    newStatus = newType === 'in' ? computeClockInStatus(db, shift, newTimestamp) : 'on-time'
  }

  const merged = {
    employee_id: newEmployeeId,
    type: newType,
    timestamp: newTimestamp,
    note: input.note !== undefined ? input.note : existing.note,
    shift_id: newShiftId,
    status: newStatus,
  }

  db.prepare(`
    UPDATE attendance_logs
    SET employee_id = @employee_id,
        type = @type,
        timestamp = @timestamp,
        note = @note,
        shift_id = @shift_id,
        status = @status,
        updated_at = @updated_at
    WHERE id = @id
  `).run({ ...merged, updated_at: now, id })

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return queryById(db, id)!
}

export function deleteAttendanceLog(
  db: Database.Database,
  id: number,
  actorAdminId: number,
): void {
  // Phase 6: Block deletes of logs in closed payroll periods
  const log = queryById(db, id)
  if (!log) throw new Error(`Attendance log with id ${id} not found`)
  guardClosedPeriod(db, log.timestamp.slice(0, 10))

  // The audit row (with a full snapshot of what was deleted) commits atomically with the
  // delete: a deleted punch must stay investigable, and an audit row must never describe
  // a delete that did not happen.
  db.transaction(() => {
    const result = db.prepare('DELETE FROM attendance_logs WHERE id = ?').run(id)
    if (result.changes === 0) {
      throw new Error(`Attendance log with id ${id} not found`)
    }
    recordAudit(db, actorAdminId, 'delete', 'attendance_logs', id, { kind: 'single_delete', row: log })
  })()
}

// ── Device Sync (ZKTeco K40 Pro / V1000) ─────────────────
// Redesigned per DEVICE_SYNC_AUDIT.md C2 findings (2026-07-08):
//   OLD: position-based IN/OUT per download batch → type flips on re-sync;
//        dedup key included derived type → same punch re-inserted with opposite type
//        after any sequence shift (device purge, manual backfill, duplicate punches)
//   NEW (Flow 2): debounce → per-day type assignment → ±60s dedup ignoring type
//
// D2 (locked): device `state` field is permanently ignored. Staff are not trained
// on OT/break state keys. Raw punch timestamps are all that matters.

/**
 * Reads sync-related device settings from payroll_settings row 1.
 * Returns safe defaults if the row or columns are missing.
 */
function getDeviceSyncSettings(db: Database.Database): {
  deviceIp: string | null
  devicePort: number
  debounceMinutes: number
  lastSyncedAt: string | null
} {
  const row = db.prepare(`
    SELECT device_ip, device_port, punch_debounce_minutes, device_last_synced_at
    FROM payroll_settings WHERE id = 1
  `).get() as {
    device_ip: string | null
    device_port: number
    punch_debounce_minutes?: number
    device_last_synced_at?: string | null
  } | undefined
  return {
    deviceIp: row?.device_ip ?? null,
    devicePort: row?.device_port ?? 4370,
    debounceMinutes: row?.punch_debounce_minutes ?? 2,
    lastSyncedAt: row?.device_last_synced_at ?? null,
  }
}

/**
 * Converts a device timestamp string to a naive local ISO string
 * ("YYYY-MM-DDTHH:MM:SS" with no timezone suffix), matching EZOffice's
 * convention. Returns null if the string cannot be parsed (M4 validation).
 */
function parseDeviceTimestamp(raw: unknown): string | null {
  if (!raw) return null
  const d = new Date(String(raw))
  if (isNaN(d.getTime())) return null // M4: explicit validation, not silent NaN
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Persists a sync run result to device_sync_log. Returns the row id.
 */
interface SyncLogRecord {
  deviceIp: string
  startedAt: string
  inserted: number
  skipped: number
  errors: string[]
  breakdown: SkipBreakdown
  deviceTotal: number
  oldestDevicePunch: string | null
  newestDevicePunch: string | null
  syncFromOverride: string | null
  watermarkBefore: string | null
  watermarkAfter: string | null
  unseenCount: number
  unseenSample: UnseenPunch[]
}

function persistSyncLog(db: Database.Database, rec: SyncLogRecord): number {
  const result = db.prepare(`
    INSERT INTO device_sync_log (
      device_ip, started_at, inserted, skipped, errors_json,
      skip_breakdown_json, device_total, oldest_device_punch, newest_device_punch,
      sync_from_override, watermark_before, watermark_after,
      unseen_before_watermark_count, unseen_before_watermark_json
    ) VALUES (
      @deviceIp, @startedAt, @inserted, @skipped, @errorsJson,
      @breakdownJson, @deviceTotal, @oldest, @newest,
      @syncFromOverride, @watermarkBefore, @watermarkAfter,
      @unseenCount, @unseenJson
    )
  `).run({
    deviceIp: rec.deviceIp,
    startedAt: rec.startedAt,
    inserted: rec.inserted,
    skipped: rec.skipped,
    errorsJson: rec.errors.length > 0 ? JSON.stringify(rec.errors) : null,
    breakdownJson: JSON.stringify(rec.breakdown),
    deviceTotal: rec.deviceTotal,
    oldest: rec.oldestDevicePunch,
    newest: rec.newestDevicePunch,
    syncFromOverride: rec.syncFromOverride,
    watermarkBefore: rec.watermarkBefore,
    watermarkAfter: rec.watermarkAfter,
    unseenCount: rec.unseenCount,
    unseenJson: rec.unseenSample.length > 0 ? JSON.stringify(rec.unseenSample) : null,
  })
  return result.lastInsertRowid as number
}

/**
 * Returns a checker for "does this employee already have a punch within ±60 s of this
 * timestamp" — type-independent, because a physical punch is unique in time whatever we
 * labelled it. The ±60 s window absorbs a manual entry and the device capturing the same
 * moment a few seconds apart. Shared by the sync's dedup and the lost-punch detection so
 * the two can never disagree about what "already present" means.
 */
function makePunchNearChecker(db: Database.Database): (employeeId: number, timestamp: string) => boolean {
  const stmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM attendance_logs
    WHERE employee_id = @employeeId
      AND timestamp >= @tsMin AND timestamp <= @tsMax
  `)
  return (employeeId, timestamp) => {
    const pMs = new Date(timestamp).getTime()
    const tsMin = parseDeviceTimestamp(new Date(pMs - 60000).toString())!
    const tsMax = parseDeviceTimestamp(new Date(pMs + 60000).toString())!
    return (stmt.get({ employeeId, tsMin, tsMax }) as { cnt: number }).cnt > 0
  }
}

/**
 * Dedups device punches against what is already stored, then assigns IN/OUT
 * by walking each employee's FULL day timeline in time order — existing logs
 * (manual entries and earlier syncs keep their stored type) interleaved with
 * the new device punches. Each new punch takes the opposite type of the punch
 * immediately before it that day; the first punch of a day is IN.
 *
 * Why not "odd position in this batch = IN": a batch rarely holds the whole
 * day. An admin's manual IN at 09:00 followed by a device punch at 13:00
 * (going out for lunch) made the device punch position 1 → IN, and every
 * later punch that day flipped with it. The same happened when a day was
 * split across two syncs, since the watermark drops the already-synced
 * morning punches from the second batch.
 *
 * Dedup (±60 s, type-independent) runs BEFORE typing so a punch already
 * captured manually never occupies a slot in the alternation.
 *
 * Exported for unit tests (the device transport itself is not mockable cheaply).
 */
export function assignDevicePunchTypes(
  db: Database.Database,
  punches: Array<{ employeeId: number; timestamp: string }>,
): { typed: Array<{ employeeId: number; timestamp: string; type: 'in' | 'out' }>; duplicates: number } {
  const hasPunchNear = makePunchNearChecker(db)
  const dayLogsStmt = db.prepare(`
    SELECT timestamp, type FROM attendance_logs
    WHERE employee_id = ? AND timestamp >= ? AND timestamp <= ?
  `)

  let duplicates = 0
  const byEmployeeDay = new Map<string, { employeeId: number; day: string; timestamps: string[] }>()
  for (const p of punches) {
    if (hasPunchNear(p.employeeId, p.timestamp)) { duplicates++; continue }

    const day = p.timestamp.slice(0, 10) // YYYY-MM-DD
    const key = `${p.employeeId}:${day}`
    const entry = byEmployeeDay.get(key) ?? { employeeId: p.employeeId, day, timestamps: [] }
    entry.timestamps.push(p.timestamp)
    byEmployeeDay.set(key, entry)
  }

  const typed: Array<{ employeeId: number; timestamp: string; type: 'in' | 'out' }> = []
  for (const { employeeId, day, timestamps } of byEmployeeDay.values()) {
    const existing = dayLogsStmt.all(employeeId, `${day}T00:00:00`, `${day}T23:59:59`) as Array<{
      timestamp: string
      type: 'in' | 'out'
    }>
    const timeline: Array<{ timestamp: string; type: 'in' | 'out' | null }> = [
      ...existing,
      ...timestamps.map((timestamp) => ({ timestamp, type: null })),
    ].sort((a, b) => a.timestamp.localeCompare(b.timestamp))

    let prevType: 'in' | 'out' | null = null
    for (const entry of timeline) {
      if (entry.type === null) {
        const type: 'in' | 'out' = prevType === 'in' ? 'out' : 'in'
        typed.push({ employeeId, timestamp: entry.timestamp, type })
        prevType = type
      } else {
        prevType = entry.type
      }
    }
  }

  // Global time order keeps the insert transaction deterministic.
  typed.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  return { typed, duplicates }
}

/** Everything `ingestDeviceRecords` needs besides the raw records themselves. */
export interface DeviceIngestContext {
  deviceIp: string
  startedAt: string
  /** device_last_synced_at as stored when the run started */
  storedWatermark: string | null
  /** admin-supplied "Sync from" cutoff for this run only; bypasses the stored watermark */
  syncFromOverride: string | null
  debounceMinutes: number
  actorAdminId: number
}

/**
 * Turns raw device records into attendance_logs rows and a fully explained sync log.
 * Split from the transport (`syncFromDeviceEthernet`) so it can be tested without a
 * physical device — the zkteco-js socket is not mockable cheaply.
 *
 * Flow (per DEVICE_SYNC_AUDIT.md Flow 2):
 *  a. Parse each record; drop any at/before the cutoff (H1 watermark optimisation).
 *     Dropped punches that have no matching row are reported as possibly lost.
 *  b. Map device user_id → employee via device_user_id; collect unmapped users.
 *  c. Debounce: collapse same-employee punches < punch_debounce_minutes apart (keep first).
 *  d. Dedup: skip if a punch exists for (employee, timestamp ±60 s) — type-independent.
 *  e. Per-day type assignment against the day's existing logs (assignDevicePunchTypes).
 *  f. Insert with source='device', device_id=deviceIp; snapshot shift + status.
 *  g. Update watermark; persist the sync log and its audit row together.
 *
 * Every skipped punch is counted under exactly one reason in `skipBreakdown`; the
 * reasons sum to `skipped`. That is the point: a bare skipped counter made a real
 * missing-punch incident impossible to diagnose afterwards.
 */
export function ingestDeviceRecords(
  db: Database.Database,
  rawLogs: unknown[],
  ctx: DeviceIngestContext,
): DeviceSyncResult {
  const errors: string[] = []
  const breakdown: SkipBreakdown = {
    beforeWatermark: 0,
    noUserId: 0,
    unparseable: 0,
    unmapped: 0,
    debounced: 0,
    duplicate: 0,
  }
  const cutoff = ctx.syncFromOverride ?? ctx.storedWatermark
  let inserted = 0
  let oldestDevicePunch: string | null = null
  let newestDevicePunch: string | null = null

  // ── a. Parse + timestamp-validate + watermark filter ───────────────────────
  type RawPunch = { deviceUserId: number; timestamp: string }
  const parsed: RawPunch[] = []
  const droppedByWatermark: RawPunch[] = []
  for (const log of rawLogs) {
    const rec = log as Record<string, unknown>
    const deviceUserId = rec.user_id ?? rec.employeeId
    if (deviceUserId == null) { breakdown.noUserId++; continue }

    const rawTimestamp = rec.record_time ?? rec.punch_time
    const timestamp = parseDeviceTimestamp(rawTimestamp) // M4
    if (!timestamp) {
      errors.push(`Skipped: Could not parse timestamp '${String(rawTimestamp)}' for device user ${String(deviceUserId)}`)
      breakdown.unparseable++
      continue
    }

    if (oldestDevicePunch === null || timestamp < oldestDevicePunch) oldestDevicePunch = timestamp
    if (newestDevicePunch === null || timestamp > newestDevicePunch) newestDevicePunch = timestamp

    // H1 watermark: skip logs at or before the cutoff (optimisation — assumes they were
    // synced already). That assumption is checked below rather than trusted blindly.
    if (cutoff && timestamp <= cutoff) {
      breakdown.beforeWatermark++
      droppedByWatermark.push({ deviceUserId: Number(deviceUserId), timestamp })
      continue
    }

    // D2: device `state` field intentionally discarded
    parsed.push({ deviceUserId: Number(deviceUserId), timestamp })
  }

  // ── b. Map device user_id → employee; collect unmapped (deduplicated) ──────
  const employeeLookupStmt = db.prepare('SELECT id FROM employees WHERE device_user_id = ?')
  const unmappedUserIds = new Set<number>()

  type MappedPunch = { employeeId: number; timestamp: string }
  const mapped: MappedPunch[] = []
  for (const punch of parsed) {
    const empRow = employeeLookupStmt.get(punch.deviceUserId) as { id: number } | undefined
    if (!empRow) {
      unmappedUserIds.add(punch.deviceUserId)
      breakdown.unmapped++
      continue
    }
    mapped.push({ employeeId: empRow.id, timestamp: punch.timestamp })
  }
  // One error message per unmapped user (not one per punch)
  for (const uid of unmappedUserIds) {
    errors.push(`Device user ${uid}: punches skipped — set the employee's device_user_id in Master Data to map them`)
  }

  // ── Lost-punch detection: watermark-dropped punches with no matching row ───
  // A punch can sit at/before the watermark yet never have been stored (device clock was
  // wrong when it was made, or a purge moved the watermark past it). Nothing is inserted
  // here — recovery stays a deliberate admin action ("Sync from") — but the admin is told.
  const hasPunchNear = makePunchNearChecker(db)
  const unseen: UnseenPunch[] = []
  for (const punch of droppedByWatermark) {
    const empRow = employeeLookupStmt.get(punch.deviceUserId) as { id: number } | undefined
    if (!empRow) continue // unmapped users are a mapping problem, reported separately
    if (!hasPunchNear(empRow.id, punch.timestamp)) {
      unseen.push({ employeeId: empRow.id, timestamp: punch.timestamp })
    }
  }
  unseen.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

  // ── c. Debounce: per employee, collapse punches < debounceMinutes apart ────
  const byEmployee = new Map<number, string[]>()
  for (const p of mapped) {
    const arr = byEmployee.get(p.employeeId) ?? []
    arr.push(p.timestamp)
    byEmployee.set(p.employeeId, arr)
  }
  // Sort each employee's punches chronologically, then apply debounce
  type DebouncedPunch = { employeeId: number; timestamp: string }
  const debounced: DebouncedPunch[] = []
  const debounceMs = ctx.debounceMinutes * 60 * 1000

  for (const [employeeId, timestamps] of byEmployee) {
    timestamps.sort()
    let prevTime = -Infinity
    for (const ts of timestamps) {
      const t = new Date(ts).getTime()
      if (t - prevTime >= debounceMs) {
        debounced.push({ employeeId, timestamp: ts })
        prevTime = t
      } else {
        breakdown.debounced++ // bounce/double-tap
      }
    }
  }

  // ── d+e+f. Dedup + per-day type assignment against EXISTING logs, then insert ─
  // See assignDevicePunchTypes() — types are derived from the full day
  // timeline (manual + previously synced + this batch), not this batch alone.
  const insertStmt = db.prepare(`
    INSERT INTO attendance_logs
      (employee_id, type, timestamp, source, device_id, shift_id, status, created_at, updated_at)
    VALUES
      (@employee_id, @type, @timestamp, 'device', @device_id, @shift_id, @status, @now, @now)
  `)

  let newestInsertedTimestamp: string | null = null

  db.transaction(() => {
    const { typed, duplicates } = assignDevicePunchTypes(db, debounced)
    breakdown.duplicate += duplicates
    for (const p of typed) {
      const shift = getEmployeeShift(db, p.employeeId)

      // Status is always computed from the punch's own timestamp vs. the employee's
      // shift + grace period — same rule clockIn()/createManualLog() use, regardless
      // of how many days ago the sync catches up on. There used to be a blanket
      // "punch date < today → force on-time" exemption here (M2), reasoned as
      // protection against a drifted device clock corrupting the late report. In
      // practice this was strictly worse: a same-day sync computed the real status,
      // but any sync delayed by even one calendar day (routine — device syncs are
      // manual/on-interval, not real-time, see the 2026-07-08 device sync entries)
      // silently downgraded every genuinely-late historical punch to 'on-time',
      // systematically under-reporting lateness. Real device-clock drift is a rare,
      // detectable condition — it already has a dedicated check (Test Connection's
      // clock-drift warning, M5, attendanceDevice.ts) that surfaces it to the admin
      // directly; it should not be papered over here by assuming every backlog sync
      // implies a bad clock.
      const status: 'on-time' | 'late' =
        p.type === 'in'
          ? computeClockInStatus(db, shift, p.timestamp)
          : 'on-time'

      const now = new Date().toISOString()
      insertStmt.run({
        employee_id: p.employeeId,
        type: p.type,
        timestamp: p.timestamp,
        device_id: ctx.deviceIp, // M3: stamp with device IP (serial available after H3)
        shift_id: shift?.id ?? null,
        status,
        now,
      })

      if (newestInsertedTimestamp === null || p.timestamp > newestInsertedTimestamp) {
        newestInsertedTimestamp = p.timestamp
      }
      inserted++
    }
  })()

  const skipped =
    breakdown.beforeWatermark + breakdown.noUserId + breakdown.unparseable +
    breakdown.unmapped + breakdown.debounced + breakdown.duplicate

  // ── g. Advance watermark (H1), persist the log and its audit row atomically ─
  // Only advance if there were no unmapped users — we must be able to re-fetch
  // their punches on the next sync after the admin maps them.
  const logId = db.transaction(() => {
    if (unmappedUserIds.size === 0 && newestInsertedTimestamp !== null) {
      db.prepare(
        'UPDATE payroll_settings SET device_last_synced_at = ? WHERE id = 1',
      ).run(newestInsertedTimestamp)
    }

    const id = persistSyncLog(db, {
      deviceIp: ctx.deviceIp,
      startedAt: ctx.startedAt,
      inserted,
      skipped,
      errors,
      breakdown,
      deviceTotal: rawLogs.length,
      oldestDevicePunch,
      newestDevicePunch,
      syncFromOverride: ctx.syncFromOverride,
      watermarkBefore: ctx.storedWatermark,
      watermarkAfter: getDeviceSyncSettings(db).lastSyncedAt,
      unseenCount: unseen.length,
      unseenSample: unseen.slice(0, MAX_UNSEEN_PUNCHES_STORED),
    })

    recordAudit(db, ctx.actorAdminId, 'create', 'device_sync_log', id, {
      kind: 'device_sync',
      syncFromOverride: ctx.syncFromOverride,
      inserted,
      skipped,
      skipBreakdown: breakdown,
      unseenBeforeWatermarkCount: unseen.length,
    })
    return id
  })()

  return {
    inserted,
    skipped,
    errors,
    syncLogId: logId,
    completedAt: nowLocalISO(),
    skipBreakdown: breakdown,
    unseenBeforeWatermarkCount: unseen.length,
  }
}

/**
 * Pulls attendance logs from a ZKTeco device and hands them to `ingestDeviceRecords`.
 * This function is only the transport; all decisions live in the ingest step.
 *
 * `syncFromOverride` (optional): admin-supplied "sync from" cutoff for this run
 * only (e.g. re-pulling a range after fixing an employee mapping or resolving a
 * conflicting log). Does not persist — the watermark still advances afterward
 * based on whatever this run actually inserts, same as an unoverridden sync. The
 * override is recorded on the sync log so a later investigation can see it was used.
 */
export async function syncFromDeviceEthernet(
  db: Database.Database,
  deviceIp: string,
  devicePort: number,
  syncFromOverride: string | null,
  actorAdminId: number,
): Promise<DeviceSyncResult> {
  const startedAt = nowLocalISO()
  const { debounceMinutes, lastSyncedAt: storedWatermark } = getDeviceSyncSettings(db)

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Zkteco = require('zkteco-js')
    const device = new Zkteco(deviceIp, devicePort, 5200, 5000) // zkteco-js is untyped; require() boundary keeps it isolated

    await device.createSocket()
    const response = await device.getAttendances()
    await device.disconnect()

    // zkteco-js getAttendances() returns { data: records }
    const rawLogs: unknown[] = Array.isArray(response) ? response : (response?.data ?? [])
    return ingestDeviceRecords(db, Array.isArray(rawLogs) ? rawLogs : [], {
      deviceIp,
      startedAt,
      storedWatermark,
      syncFromOverride,
      debounceMinutes,
      actorAdminId,
    })
  } catch (err) {
    throw new Error(`Device sync failed: ${String(err)}`)
  }
}

/**
 * One-time repair for device-synced logs typed wrong by the old batch-position
 * rule (see assignDevicePunchTypes): re-walks each employee-day that has device
 * logs, in time order. Manual logs are anchors — their type is never changed —
 * and each device log takes the opposite type of the punch before it that day
 * (first punch of the day = IN). That is exactly the rule a fresh sync now uses,
 * so this brings old data in line without purging and re-pulling from the device.
 *
 * A device log an admin already corrected by hand is safe: if the day's timeline
 * already alternates, walking it reproduces the same types and nothing changes.
 *
 * When a type flips, `status` is recomputed (IN → late/on-time from the log's own
 * shift snapshot; OUT → 'on-time', same as sync). Days inside a closed payroll
 * period are skipped and counted, never rewritten. `dryRun` reports what would
 * change without writing, for the UI's preview step.
 */
export function retypeDeviceLogs(
  db: Database.Database,
  options: { dateFrom?: string; dateTo?: string; dryRun?: boolean } = {},
): { updated: number; unchanged: number; skippedClosedPeriod: number } {
  const { dateFrom, dateTo, dryRun = false } = options
  const rangeClause = dateFrom && dateTo ? 'AND date(timestamp) >= @dateFrom AND date(timestamp) <= @dateTo' : ''
  const days = db.prepare(`
    SELECT DISTINCT employee_id, date(timestamp) AS day
    FROM attendance_logs
    WHERE source = 'device'
    ${rangeClause}
    ORDER BY employee_id, day
  `).all({ dateFrom: dateFrom ?? '', dateTo: dateTo ?? '' }) as { employee_id: number; day: string }[]

  const dayLogsStmt = db.prepare(`
    SELECT id, type, timestamp, source, shift_id, status
    FROM attendance_logs
    WHERE employee_id = ? AND date(timestamp) = ?
    ORDER BY timestamp, id
  `)
  const closedStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM payroll_periods
    WHERE status = 'closed' AND start_date <= ? AND end_date >= ?
  `)
  const shiftStmt = db.prepare('SELECT * FROM shifts WHERE id = ?')
  const updateStmt = db.prepare('UPDATE attendance_logs SET type = ?, status = ?, updated_at = ? WHERE id = ?')
  const now = new Date().toISOString()

  let updated = 0
  let unchanged = 0
  let skippedClosedPeriod = 0

  db.transaction(() => {
    for (const { employee_id, day } of days) {
      const logs = dayLogsStmt.all(employee_id, day) as {
        id: number
        type: 'in' | 'out'
        timestamp: string
        source: 'manual' | 'device'
        shift_id: number | null
        status: string
      }[]

      if ((closedStmt.get(day, day) as { cnt: number }).cnt > 0) {
        skippedClosedPeriod += logs.filter((l) => l.source === 'device').length
        continue
      }

      let prevType: 'in' | 'out' | null = null
      for (const log of logs) {
        if (log.source !== 'device') { prevType = log.type; continue }

        const correctType: 'in' | 'out' = prevType === 'in' ? 'out' : 'in'
        prevType = correctType
        if (correctType === log.type) { unchanged++; continue }

        const shift = log.shift_id ? (shiftStmt.get(log.shift_id) as Shift | undefined) ?? null : null
        const status = correctType === 'in' ? computeClockInStatus(db, shift, log.timestamp) : 'on-time'
        if (!dryRun) updateStmt.run(correctType, status, now, log.id)
        updated++
      }
    }
  })()

  return { updated, unchanged, skippedClosedPeriod }
}

/**
 * One-time correction for device-synced IN punches whose `status` was baked in
 * wrong by the old M2 blanket "historical → on-time" rule removed above (see the
 * comment on the insert loop in syncFromDeviceEthernet). Recomputes `status` from
 * the row's own already-snapshotted `shift_id` + timestamp against the current
 * grace period — the same rule the fixed sync path uses — and updates only rows
 * whose status actually changes. Does not touch the device, the watermark, or
 * manual-source logs (createManualLog never had this bug). Rows inside a closed
 * payroll period are skipped, not overwritten (same immutability rule as every
 * other attendance_logs mutation) and counted separately so the admin can see
 * they need the period re-opened to be corrected.
 */
export function recomputeDeviceLogStatuses(
  db: Database.Database,
  dateFrom?: string,
  dateTo?: string,
): { updated: number; unchanged: number; skippedClosedPeriod: number } {
  const rangeClause = dateFrom && dateTo ? 'AND date(timestamp) >= @dateFrom AND date(timestamp) <= @dateTo' : ''
  const rows = db.prepare(`
    SELECT id, timestamp, shift_id, status
    FROM attendance_logs
    WHERE source = 'device' AND type = 'in'
    ${rangeClause}
  `).all({ dateFrom: dateFrom ?? '', dateTo: dateTo ?? '' }) as
    { id: number; timestamp: string; shift_id: number | null; status: string }[]

  const shiftStmt = db.prepare('SELECT * FROM shifts WHERE id = ?')
  const updateStmt = db.prepare('UPDATE attendance_logs SET status = ?, updated_at = ? WHERE id = ?')
  const now = new Date().toISOString()

  let updated = 0
  let unchanged = 0
  let skippedClosedPeriod = 0

  db.transaction(() => {
    for (const row of rows) {
      const date = row.timestamp.slice(0, 10)
      const closed = db.prepare(`
        SELECT COUNT(*) AS cnt FROM payroll_periods
        WHERE status = 'closed' AND start_date <= ? AND end_date >= ?
      `).get(date, date) as { cnt: number }
      if (closed.cnt > 0) { skippedClosedPeriod++; continue }

      // Never override an admin's manual excuseLate() decision — that's a deliberate
      // human judgment call, not a value this mechanical recompute should touch.
      if (row.status === 'excused-late') { unchanged++; continue }

      const shift = row.shift_id ? (shiftStmt.get(row.shift_id) as Shift | undefined) ?? null : null
      const correctStatus = computeClockInStatus(db, shift, row.timestamp)
      if (correctStatus === row.status) { unchanged++; continue }
      updateStmt.run(correctStatus, now, row.id)
      updated++
    }
  })()

  return { updated, unchanged, skippedClosedPeriod }
}

/**
 * Counts attendance_logs matching a date range + source filter, without
 * deleting anything. Used by the UI to show the admin what a bulk purge
 * would affect before they confirm it.
 */
export function countAttendanceLogsForPurge(
  db: Database.Database,
  dateFrom: string,
  dateTo: string,
  source: AttendanceLogPurgeSource,
): number {
  const sourceClause = source === 'all' ? '' : 'AND source = @source'
  const row = db.prepare(`
    SELECT COUNT(*) AS cnt FROM attendance_logs
    WHERE date(timestamp) >= @dateFrom AND date(timestamp) <= @dateTo
    ${sourceClause}
  `).get({ dateFrom, dateTo, source }) as { cnt: number }
  return row.cnt
}

/**
 * Permanently deletes attendance_logs in a date range, optionally scoped to
 * a single source ('manual' or 'device') or both ('all'). Generalizes the
 * original device-only sync cleanup tool into a general admin escape hatch
 * for correcting test data or bad batches, on either source.
 *
 * Blocked for any date range overlapping a closed payroll period — same
 * immutability rule as single-row edit/delete (guardClosedPeriod). Bulk
 * purge is not an exception to period locking; the admin must re-open the
 * period first, same as they would to fix a single log.
 *
 * When source is 'device' or 'all', the device sync watermark is adjusted so
 * the purged range isn't silently re-pulled on the next sync. The device
 * itself has no way to selectively delete a log or a date range — the ZK
 * protocol only exposes "wipe all attendance logs" or "delete a whole user"
 * — so a purged range's raw punches still physically exist on the device.
 * `resyncMode` controls how the watermark is adjusted:
 *
 *  - 'skip-range' (default): advance the watermark to the end of `dateTo`
 *    (never rewinding it if it's already later) so the purged range is never
 *    re-pulled. Use this for genuinely bad/conflicting punches the admin has
 *    replaced with correct manual logs.
 *  - 'full': reset the watermark entirely so the *next* sync re-pulls all
 *    device history from the beginning. Use this after fixing something that
 *    affects re-derivation of the purged range (e.g. an employee's
 *    device_user_id mapping), where the device data itself is still wanted
 *    back.
 */
export function purgeAttendanceLogs(
  db: Database.Database,
  dateFrom: string,
  dateTo: string,
  source: AttendanceLogPurgeSource,
  resyncMode: 'skip-range' | 'full',
  actorAdminId: number,
): { deleted: number } {
  if (dateFrom > dateTo) {
    throw new Error('dateFrom must not be after dateTo')
  }
  guardClosedPeriodRange(db, dateFrom, dateTo)

  return db.transaction(() => {
    const sourceClause = source === 'all' ? '' : 'AND source = @source'
    const watermarkBefore = getDeviceSyncSettings(db).lastSyncedAt

    // Snapshot first: after the DELETE these rows are unrecoverable, and the audit row is
    // the only way anyone can later see what a purge removed.
    const rowsToDelete = db.prepare(`
      SELECT * FROM attendance_logs
      WHERE date(timestamp) >= @dateFrom AND date(timestamp) <= @dateTo
      ${sourceClause}
      ORDER BY timestamp, id
    `).all({ dateFrom, dateTo, source })

    const result = db.prepare(`
      DELETE FROM attendance_logs
      WHERE date(timestamp) >= @dateFrom AND date(timestamp) <= @dateTo
      ${sourceClause}
    `).run({ dateFrom, dateTo, source })

    if (source !== 'manual') {
      if (resyncMode === 'full') {
        db.prepare(
          'UPDATE payroll_settings SET device_last_synced_at = NULL WHERE id = 1',
        ).run()
      } else {
        const skipUntil = `${dateTo}T23:59:59`
        db.prepare(`
          UPDATE payroll_settings
          SET device_last_synced_at = CASE
            WHEN device_last_synced_at IS NULL OR device_last_synced_at < @skipUntil
              THEN @skipUntil
            ELSE device_last_synced_at
          END
          WHERE id = 1
        `).run({ skipUntil })
      }
    }

    // Recorded even when 0 rows were deleted: 'skip-range' moves the sync watermark
    // regardless, which is a data-hiding side effect that must be visible afterwards.
    recordAudit(db, actorAdminId, 'delete', 'attendance_logs', null, {
      kind: 'bulk_purge',
      dateFrom,
      dateTo,
      source,
      resyncMode,
      deleted: result.changes,
      watermarkBefore,
      watermarkAfter: getDeviceSyncSettings(db).lastSyncedAt,
      rows: rowsToDelete,
    })

    return { deleted: result.changes }
  })()
}

// ── Phase C (C2): Shifts ─────────────────────────────────

export function listShifts(db: Database.Database): Shift[] {
  return db.prepare('SELECT * FROM shifts ORDER BY name ASC').all() as Shift[]
}

export function getShiftById(db: Database.Database, id: number): Shift | null {
  const row = db.prepare('SELECT * FROM shifts WHERE id = ?').get(id) as Shift | undefined
  return row ?? null
}

export function createShift(db: Database.Database, input: CreateShiftInput): Shift {
  const now = new Date().toISOString()
  try {
    const result = db.prepare(`
      INSERT INTO shifts (name, start_time, end_time, standard_hours, break_minutes, created_at, updated_at)
      VALUES (@name, @start_time, @end_time, @standard_hours, @break_minutes, @created_at, @updated_at)
    `).run({
      name: input.name,
      start_time: input.start_time,
      end_time: input.end_time,
      standard_hours: input.standard_hours,
      break_minutes: input.break_minutes,
      created_at: now,
      updated_at: now,
    })
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return getShiftById(db, result.lastInsertRowid as number)!
  } catch (err) {
    throw new Error(`Failed to create shift: ${String(err)}`)
  }
}

export function updateShift(db: Database.Database, id: number, input: UpdateShiftInput): Shift {
  const existing = getShiftById(db, id)
  if (!existing) {
    throw new Error(`Shift with id ${id} not found`)
  }
  const now = new Date().toISOString()
  db.prepare(`
    UPDATE shifts
    SET name = @name,
        start_time = @start_time,
        end_time = @end_time,
        standard_hours = @standard_hours,
        break_minutes = @break_minutes,
        updated_at = @updated_at
    WHERE id = @id
  `).run({
    name: input.name ?? existing.name,
    start_time: input.start_time ?? existing.start_time,
    end_time: input.end_time ?? existing.end_time,
    standard_hours: input.standard_hours ?? existing.standard_hours,
    break_minutes: input.break_minutes ?? existing.break_minutes,
    updated_at: now,
    id,
  })
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return getShiftById(db, id)!
}

export function deleteShift(db: Database.Database, id: number): void {
  const result = db.prepare('DELETE FROM shifts WHERE id = ?').run(id)
  if (result.changes === 0) {
    throw new Error(`Shift with id ${id} not found`)
  }
  // employees.shift_id and attendance_logs.shift_id are ON DELETE SET NULL,
  // so removing a shift definition doesn't lose employee/punch records.
}

/**
 * Assigns a shift to an employee (their default shift). Pass null to clear.
 * Returns the updated employee row (with shift_name joined).
 */
export function assignShiftToEmployee(
  db: Database.Database,
  employeeId: number,
  shiftId: number | null,
): { id: number; name: string; shift_id: number | null; shift_name: string | null } {
  const emp = db.prepare('SELECT id, name FROM employees WHERE id = ?').get(employeeId) as
    | { id: number; name: string }
    | undefined
  if (!emp) {
    throw new Error(`Employee with id ${employeeId} not found`)
  }
  if (shiftId !== null) {
    const shift = getShiftById(db, shiftId)
    if (!shift) {
      throw new Error(`Shift with id ${shiftId} not found`)
    }
  }
  const now = new Date().toISOString()
  db.prepare('UPDATE employees SET shift_id = ?, updated_at = ? WHERE id = ?').run(
    shiftId,
    now,
    employeeId,
  )
  const row = db.prepare(`
    SELECT e.id, e.name, e.shift_id, s.name AS shift_name
    FROM employees e LEFT JOIN shifts s ON s.id = e.shift_id
    WHERE e.id = ?
  `).get(employeeId) as { id: number; name: string; shift_id: number | null; shift_name: string | null }
  return row
}

// ── Phase C (C1): Leave ──────────────────────────────────

/**
 * Returns the leave balance for an employee in a given year.
 * Missing entitlement rows are treated as 0 (the admin hasn't allocated yet).
 * Unpaid leave is reported as 0 balance (no cap — informational only).
 */
export function getEmployeeLeaveBalance(
  db: Database.Database,
  employeeId: number,
  year: number,
): LeaveBalance {
  const rows = db.prepare(`
    SELECT leave_type, balance FROM employee_leave_entitlements
    WHERE employee_id = ? AND year = ?
  `).all(employeeId, year) as Array<{ leave_type: string; balance: number }>

  const balance: LeaveBalance = { annual: 0, sick: 0, unpaid: 0 }
  for (const row of rows) {
    if (row.leave_type === 'annual') balance.annual = row.balance
    else if (row.leave_type === 'sick') balance.sick = row.balance
    // unpaid has no cap; balance stays 0 (informational)
  }
  return balance
}

/** Returns the entitlement row (or null) for a given employee × type × year. */
function getLeaveEntitlement(
  db: Database.Database,
  employeeId: number,
  leaveType: string,
  year: number,
): LeaveEntitlement | null {
  const row = db.prepare(`
    SELECT * FROM employee_leave_entitlements
    WHERE employee_id = ? AND leave_type = ? AND year = ?
  `).get(employeeId, leaveType, year) as LeaveEntitlement | undefined
  return row ?? null
}

/**
 * Lists every active employee's annual/sick leave entitlement balance for a given
 * year. Employees with no entitlement row yet are still listed (null balances) so
 * the admin can see who still needs initializeYearlyLeaveEntitlements() or a manual
 * upsertLeaveEntitlement() override — the alternative (omitting them) would make an
 * employee simply disappear from the list, which is worse for spotting a gap.
 */
export function listLeaveEntitlements(db: Database.Database, year: number): LeaveEntitlementRow[] {
  return db.prepare(`
    SELECT
      e.id AS employee_id,
      e.name AS employee_name,
      ? AS year,
      (SELECT balance FROM employee_leave_entitlements WHERE employee_id = e.id AND leave_type = 'annual' AND year = ?) AS annual_balance,
      (SELECT balance FROM employee_leave_entitlements WHERE employee_id = e.id AND leave_type = 'sick' AND year = ?) AS sick_balance
    FROM employees e
    WHERE e.status = 'active'
    ORDER BY e.name ASC
  `).all(year, year, year) as LeaveEntitlementRow[]
}

/**
 * Creates or updates a single employee's leave entitlement balance for a
 * leave type × year — the per-employee override path (e.g. a mid-year hire's
 * prorated allocation, or a manual top-up). Only 'annual'/'sick' are settable
 * here; 'unpaid' has no cap by design (see getEmployeeLeaveBalance).
 */
export function upsertLeaveEntitlement(
  db: Database.Database,
  input: UpsertLeaveEntitlementInput,
): LeaveEntitlement {
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO employee_leave_entitlements (employee_id, leave_type, balance, year, created_at, updated_at)
    VALUES (@employee_id, @leave_type, @balance, @year, @now, @now)
    ON CONFLICT(employee_id, leave_type, year) DO UPDATE SET
      balance = excluded.balance,
      updated_at = @now
  `).run({ ...input, now })

  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return getLeaveEntitlement(db, input.employee_id, input.leave_type, input.year)!
}

/**
 * Bulk-applies the company-wide default annual/sick leave days (payroll_settings)
 * to every active employee for the given year — the "new year rollover" action the
 * admin triggers manually (see 2026-07-15 decision log entry). Only fills in rows
 * that don't already exist; an employee with an existing row for that year (from a
 * prior initialize run or a manual upsertLeaveEntitlement override) is left
 * untouched, so re-running this is always safe and never clobbers an adjustment.
 */
export function initializeYearlyLeaveEntitlements(
  db: Database.Database,
  year: number,
): { created: number; skipped: number } {
  const settings = db.prepare(`
    SELECT default_annual_leave_days, default_sick_leave_days FROM payroll_settings WHERE id = 1
  `).get() as { default_annual_leave_days: number; default_sick_leave_days: number } | undefined
  if (!settings) {
    throw new Error('Payroll settings row not found — migration should have seeded id=1')
  }

  const employees = db.prepare(`SELECT id FROM employees WHERE status = 'active'`).all() as Array<{ id: number }>
  const now = new Date().toISOString()

  const insertIfMissing = db.prepare(`
    INSERT OR IGNORE INTO employee_leave_entitlements (employee_id, leave_type, balance, year, created_at, updated_at)
    VALUES (@employee_id, @leave_type, @balance, @year, @now, @now)
  `)

  let created = 0
  let skipped = 0
  const applyAll = db.transaction(() => {
    for (const emp of employees) {
      for (const [leaveType, balance] of [
        ['annual', settings.default_annual_leave_days],
        ['sick', settings.default_sick_leave_days],
      ] as const) {
        const result = insertIfMissing.run({ employee_id: emp.id, leave_type: leaveType, balance, year, now })
        if (result.changes > 0) created++
        else skipped++
      }
    }
  })
  applyAll()

  return { created, skipped }
}

/** Counts inclusive days between two YYYY-MM-DD dates. */
function countDaysInclusive(dateFrom: string, dateTo: string): number {
  const from = new Date(dateFrom + 'T00:00:00')
  const to = new Date(dateTo + 'T00:00:00')
  const ms = to.getTime() - from.getTime()
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1
}

/**
 * Creates a leave request. Rejects if:
 *  - date_to < date_from (caught by Zod/DB CHECK, but double-check here)
 *  - the date range overlaps an existing pending/approved request for the same employee
 *  - the leave type is annual/sick AND the available balance is 0 (no entitlement row
 *    or balance already exhausted). Unpaid leave has no balance check.
 *
 * The balance is NOT decremented here — that happens on approval, so rejecting a
 * request never touches the balance and a pending request doesn't reserve days.
 */
export function createLeaveRequest(
  db: Database.Database,
  input: CreateLeaveRequestInput,
): LeaveRecord {
  if (input.date_to < input.date_from) {
    throw new Error('date_to must be on or after date_from')
  }

  // Overlap check: any existing pending/approved leave for this employee that
  // intersects the requested range. Rejected leave doesn't block new requests.
  const overlap = db.prepare(`
    SELECT COUNT(*) as cnt FROM leave_records
    WHERE employee_id = ?
      AND status IN ('pending', 'approved')
      AND date_to >= ? AND date_from <= ?
  `).get(input.employee_id, input.date_from, input.date_to) as { cnt: number }
  if (overlap.cnt > 0) {
    throw new Error(
      `Leave request overlaps an existing pending/approved leave for employee ${input.employee_id}`,
    )
  }

  // Balance check for capped leave types. Unpaid leave skips this.
  if (input.leave_type !== 'unpaid') {
    const year = parseInt(input.date_from.slice(0, 4), 10)
    const balance = getEmployeeLeaveBalance(db, input.employee_id, year)
    const available = input.leave_type === 'annual' ? balance.annual : balance.sick
    const requested = countDaysInclusive(input.date_from, input.date_to)
    if (available <= 0) {
      throw new Error(
        `Employee ${input.employee_id} has no ${input.leave_type} leave balance for ${year}`,
      )
    }
    if (requested > available) {
      throw new Error(
        `Requested ${requested} day(s) of ${input.leave_type} leave exceeds available balance of ${available}`,
      )
    }
  }

  const now = new Date().toISOString()
  try {
    const result = db.prepare(`
      INSERT INTO leave_records (employee_id, leave_type, date_from, date_to, reason, status, created_at, updated_at)
      VALUES (@employee_id, @leave_type, @date_from, @date_to, @reason, 'pending', @created_at, @updated_at)
    `).run({
      employee_id: input.employee_id,
      leave_type: input.leave_type,
      date_from: input.date_from,
      date_to: input.date_to,
      reason: input.reason ?? null,
      created_at: now,
      updated_at: now,
    })
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return getLeaveRecordById(db, result.lastInsertRowid as number)!
  } catch (err) {
    throw new Error(`Failed to create leave request: ${String(err)}`)
  }
}

/** Fetches a single leave record with employee name joined. */
function getLeaveRecordById(db: Database.Database, id: number): LeaveRecord | null {
  const row = db.prepare(`
    SELECT l.id, l.employee_id, e.name AS employee_name,
           l.leave_type, l.date_from, l.date_to, l.reason, l.status,
           l.created_at, l.updated_at
    FROM leave_records l
    LEFT JOIN employees e ON e.id = l.employee_id
    WHERE l.id = ?
  `).get(id) as LeaveRecord | undefined
  return row ?? null
}

export function listLeaveRecords(
  db: Database.Database,
  filters?: { employeeId?: number; status?: string; dateFrom?: string; dateTo?: string },
): LeaveRecord[] {
  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  if (filters?.employeeId) {
    conditions.push('l.employee_id = @employeeId')
    params.employeeId = filters.employeeId
  }
  if (filters?.status) {
    conditions.push('l.status = @status')
    params.status = filters.status
  }
  if (filters?.dateFrom) {
    conditions.push('l.date_to >= @dateFrom')
    params.dateFrom = filters.dateFrom
  }
  if (filters?.dateTo) {
    conditions.push('l.date_from <= @dateTo')
    params.dateTo = filters.dateTo
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return db.prepare(`
    SELECT l.id, l.employee_id, e.name AS employee_name,
           l.leave_type, l.date_from, l.date_to, l.reason, l.status,
           l.created_at, l.updated_at
    FROM leave_records l
    LEFT JOIN employees e ON e.id = l.employee_id
    ${where}
    ORDER BY l.date_from DESC, l.created_at DESC
  `).all(params) as LeaveRecord[]
}

/**
 * Approves a pending leave request and decrements the employee's entitlement balance
 * for the leave type × year. Wrapped in a transaction so the balance and status
 * always move together. Throws if the request isn't pending or the balance is
 * insufficient (the balance was checked at request time, but the admin may have
 * approved other leave in the meantime — re-check at approval).
 */
export function approveLeave(db: Database.Database, id: number): LeaveRecord {
  return db.transaction(() => {
    const record = getLeaveRecordById(db, id)
    if (!record) {
      throw new Error(`Leave record with id ${id} not found`)
    }
    if (record.status !== 'pending') {
      throw new Error(`Leave record ${id} is already ${record.status} (only pending can be approved)`)
    }

    // Decrement balance for capped leave types. Unpaid leave has no balance.
    if (record.leave_type !== 'unpaid') {
      const year = parseInt(record.date_from.slice(0, 4), 10)
      const days = countDaysInclusive(record.date_from, record.date_to)
      const entitlement = getLeaveEntitlement(db, record.employee_id, record.leave_type, year)
      if (!entitlement) {
        throw new Error(
          `No ${record.leave_type} leave entitlement exists for employee ${record.employee_id} in ${year}`,
        )
      }
      if (entitlement.balance < days) {
        throw new Error(
          `Insufficient ${record.leave_type} leave balance: have ${entitlement.balance}, need ${days}`,
        )
      }
      const now = new Date().toISOString()
      db.prepare(`
        UPDATE employee_leave_entitlements
        SET balance = balance - ?, updated_at = ?
        WHERE id = ?
      `).run(days, now, entitlement.id)
    }

    const now = new Date().toISOString()
    db.prepare(`
      UPDATE leave_records SET status = 'approved', updated_at = ? WHERE id = ?
    `).run(now, id)

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return getLeaveRecordById(db, id)!
  })()
}

/** Rejects a pending leave request. No balance change (balance is only touched on approval). */
export function rejectLeave(db: Database.Database, id: number): LeaveRecord {
  const record = getLeaveRecordById(db, id)
  if (!record) {
    throw new Error(`Leave record with id ${id} not found`)
  }
  if (record.status !== 'pending') {
    throw new Error(`Leave record ${id} is already ${record.status} (only pending can be rejected)`)
  }
  const now = new Date().toISOString()
  db.prepare(`UPDATE leave_records SET status = 'rejected', updated_at = ? WHERE id = ?`).run(now, id)
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return getLeaveRecordById(db, id)!
}

// ── Phase C (C3): Late detection ─────────────────────────

/**
 * Marks a 'late' attendance log as 'excused-late' (admin override — e.g. employee
 * had a valid reason). Only applies to logs currently flagged 'late'. Returns the
 * updated log. This is the only way a log becomes 'excused-late'.
 */
export function excuseLateEntry(db: Database.Database, logId: number): AttendanceLog {
  const existing = queryById(db, logId)
  if (!existing) {
    throw new Error(`Attendance log with id ${logId} not found`)
  }
  if (existing.status !== 'late') {
    throw new Error(
      `Attendance log ${logId} has status '${existing.status}' (only 'late' logs can be excused)`,
    )
  }
  const now = new Date().toISOString()
  db.prepare(`UPDATE attendance_logs SET status = 'excused-late', updated_at = ? WHERE id = ?`).run(
    now,
    logId,
  )
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return queryById(db, logId)!
}

/**
 * Phase 7: Late report from daily_attendance_records (processed data).
 * minutes_late is pre-computed by the processing engine — no need to re-derive
 * from raw logs and shift start times.
 */
export function getLateReport(db: Database.Database, year: number, month: number): LateReportRow[] {
  const pad = (n: number) => String(n).padStart(2, '0')
  const monthStart = `${year}-${pad(month)}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const monthEnd = `${year}-${pad(month)}-${pad(lastDay)}`

  const rows = db.prepare(`
    SELECT
      dar.employee_id,
      e.name AS employee_name,
      dar.attendance_status,
      SUM(dar.minutes_late) AS total_minutes_late,
      COUNT(*) AS event_count
    FROM daily_attendance_records dar
    LEFT JOIN employees e ON e.id = dar.employee_id
    WHERE dar.date >= ? AND dar.date <= ?
      AND dar.attendance_status IN ('late', 'excused_late')
    GROUP BY dar.employee_id, dar.attendance_status
  `).all(monthStart, monthEnd) as Array<{
    employee_id: number
    employee_name: string
    attendance_status: string
    total_minutes_late: number
    event_count: number
  }>

  const byEmployee = new Map<number, LateReportRow>()
  for (const row of rows) {
    const existing = byEmployee.get(row.employee_id)
    if (existing) {
      if (row.attendance_status === 'late') existing.count_late += row.event_count
      else existing.count_excused += row.event_count
      existing.total_minutes_late += row.total_minutes_late
    } else {
      byEmployee.set(row.employee_id, {
        employee_id: row.employee_id,
        employee_name: row.employee_name,
        count_late: row.attendance_status === 'late' ? row.event_count : 0,
        count_excused: row.attendance_status === 'excused_late' ? row.event_count : 0,
        total_minutes_late: row.total_minutes_late,
        avg_minutes_late: 0,
      })
    }
  }

  const result = Array.from(byEmployee.values()).map((r) => {
    const total = r.count_late + r.count_excused
    return { ...r, avg_minutes_late: total > 0 ? Math.round((r.total_minutes_late / total) * 10) / 10 : 0 }
  })

  result.sort((a, b) => b.total_minutes_late - a.total_minutes_late || b.count_late - a.count_late)
  return result
}

/**
 * Break report: per-employee count of days their rest/lunch break exceeded the
 * shift's allowed break_minutes, for a given month. Reads break_minutes_over,
 * pre-computed by the processing engine from actual IN/OUT session gaps —
 * see attendanceProcessor.ts Stage 10. Only days with an actual overage
 * (break_minutes_over > 0) are counted; days within the allowance don't appear.
 */
export function getBreakReport(db: Database.Database, year: number, month: number): BreakReportRow[] {
  const pad = (n: number) => String(n).padStart(2, '0')
  const monthStart = `${year}-${pad(month)}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const monthEnd = `${year}-${pad(month)}-${pad(lastDay)}`

  const rows = db.prepare(`
    SELECT
      dar.employee_id,
      e.name AS employee_name,
      COUNT(*) AS days_over_limit,
      SUM(dar.break_minutes_over) AS total_minutes_over
    FROM daily_attendance_records dar
    LEFT JOIN employees e ON e.id = dar.employee_id
    WHERE dar.date >= ? AND dar.date <= ?
      AND dar.break_minutes_over > 0
    GROUP BY dar.employee_id
  `).all(monthStart, monthEnd) as Array<{
    employee_id: number
    employee_name: string
    days_over_limit: number
    total_minutes_over: number
  }>

  const result: BreakReportRow[] = rows.map((r) => ({
    ...r,
    avg_minutes_over: r.days_over_limit > 0 ? Math.round((r.total_minutes_over / r.days_over_limit) * 10) / 10 : 0,
  }))

  result.sort((a, b) => b.total_minutes_over - a.total_minutes_over || b.days_over_limit - a.days_over_limit)
  return result
}

// ── Phase C (C4): Monthly calendar + Excel export ─────────

/**
 * Phase 7: Monthly calendar from daily_attendance_records (processed data).
 * All attendance statuses, hours, and leave classification are pre-computed
 * by the processing engine — the calendar is now a simple read query.
 */
/**
 * Calendar month view. Kept for the existing month-based screens; payroll
 * reconciliation should use getPeriodCalendar instead, since a payroll period rarely
 * lines up with a calendar month.
 */
export function getMonthlyCalendar(
  db: Database.Database,
  employeeId: number,
  year: number,
  month: number,
): AttendanceMonthlyCalendar {
  const pad = (n: number) => String(n).padStart(2, '0')
  const monthStart = `${year}-${pad(month)}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const monthEnd = `${year}-${pad(month)}-${pad(lastDay)}`
  return buildCalendarForRange(db, employeeId, monthStart, monthEnd, null)
}

/**
 * Payroll-period view — the same calendar over a payroll period's real date range.
 *
 * Added 2026-08-27: the month view could not be reconciled against a payroll run,
 * because payroll pays on periods (e.g. 26 Jul - 25 Aug) while this screen only ever
 * showed calendar months. Comparing the two made correct payroll figures look wrong.
 */
export function getPeriodCalendar(
  db: Database.Database,
  employeeId: number,
  payrollPeriodId: number,
): AttendanceMonthlyCalendar {
  const period = db.prepare('SELECT id, name, start_date, end_date FROM payroll_periods WHERE id = ?')
    .get(payrollPeriodId) as { id: number; name: string; start_date: string; end_date: string } | undefined
  if (!period) throw new Error(`Payroll period ${payrollPeriodId} not found`)
  return buildCalendarForRange(db, employeeId, period.start_date, period.end_date, period.name)
}

/**
 * Shared builder for both views — one implementation so the month and period views can
 * never drift apart in how they classify a day or total up hours (Claude.md §4).
 */
function buildCalendarForRange(
  db: Database.Database,
  employeeId: number,
  rangeStart: string,
  rangeEnd: string,
  periodName: string | null,
): AttendanceMonthlyCalendar {
  const pad = (n: number) => String(n).padStart(2, '0')

  const emp = db.prepare('SELECT id, name FROM employees WHERE id = ?').get(employeeId) as
    | { id: number; name: string } | undefined
  if (!emp) throw new Error(`Employee with id ${employeeId} not found`)

  const rows = db.prepare(`
    SELECT date, attendance_status, leave_type, first_in, last_out,
           total_clocked_hours, regular_hours, ot_hours,
           rest_day_hours, rest_day_ot_hours, holiday_hours, holiday_ot_hours,
           calendar_type
    FROM daily_attendance_records
    WHERE employee_id = ? AND date >= ? AND date <= ?
    ORDER BY date ASC
  `).all(employeeId, rangeStart, rangeEnd) as Array<{
    date: string
    attendance_status: string
    leave_type: string | null
    first_in: string | null
    last_out: string | null
    total_clocked_hours: number
    regular_hours: number
    ot_hours: number
    rest_day_hours: number
    rest_day_ot_hours: number
    holiday_hours: number
    holiday_ot_hours: number
    calendar_type: string
  }>

  const recordByDate = new Map<string, typeof rows[0]>()
  for (const r of rows) {
    recordByDate.set(r.date, r)
  }

  const days: AttendanceSummaryDay[] = []
  let totalHours = 0
  let totalRegularHours = 0
  let totalOtHours = 0
  let totalPremiumHours = 0
  let daysWorked = 0
  let daysLate = 0
  let daysLeave = 0

  const round2 = (n: number) => Math.round(n * 100) / 100

  // Walk every calendar day in the range so gaps show as rows rather than vanishing.
  const cursor = new Date(`${rangeStart}T00:00:00`)
  const rangeEndDate = new Date(`${rangeEnd}T00:00:00`)

  while (cursor <= rangeEndDate) {
    const dateStr = `${cursor.getFullYear()}-${pad(cursor.getMonth() + 1)}-${pad(cursor.getDate())}`
    cursor.setDate(cursor.getDate() + 1)

    const rec = recordByDate.get(dateStr)

    if (!rec) {
      // No processed record — treat as absent (no data available)
      days.push({ date: dateStr, first_in: null, last_out: null, hours_worked: 0, regular_hours: 0, ot_hours: 0, premium_hours: 0, status: 'absent', leave_type: null })
      continue
    }

    const status = rec.attendance_status

    // Rest-day and public-holiday work is paid, so it must be visible — but in its OWN
    // bucket, exactly as payroll stores it. Folding it into regular_hours made this
    // screen report more regular hours than the payroll run (found 2026-08-27).
    const premium = rec.rest_day_hours + rec.holiday_hours
      + rec.rest_day_ot_hours + rec.holiday_ot_hours

    // Map processing-engine statuses to UI-compatible statuses
    if (status === 'on_leave' || status === 'holiday' || status === 'weekly_off' || status === 'emergency_closure') {
      const regular = round2(rec.regular_hours) // paid annual/sick leave credits ordinary hours
      const premiumHrs = round2(premium)
      const clocked = round2(rec.total_clocked_hours)
      totalHours += clocked
      totalRegularHours += regular
      totalPremiumHours += premiumHrs
      days.push({
        date: dateStr,
        first_in: rec.first_in,
        last_out: rec.last_out,
        hours_worked: clocked,
        regular_hours: regular,
        ot_hours: 0,
        premium_hours: premiumHrs,
        status: 'leave',
        leave_type: (rec.leave_type as LeaveRecord['leave_type']) ?? null,
      })
      daysLeave++
      continue
    }

    if (status === 'absent' || status === 'no_show') {
      days.push({ date: dateStr, first_in: rec.first_in, last_out: rec.last_out, hours_worked: 0, regular_hours: 0, ot_hours: 0, premium_hours: 0, status: 'absent', leave_type: null })
      continue
    }

    // Working day statuses: present, late, excused_late, early_out
    const hours = round2(rec.total_clocked_hours)
    const regular = round2(rec.regular_hours)
    const ot = round2(rec.ot_hours)
    const premiumHrs = round2(premium)
    totalHours += hours
    totalRegularHours += regular
    totalOtHours += ot
    totalPremiumHours += premiumHrs
    daysWorked++

    let dayStatus: AttendanceSummaryDay['status'] = 'on-time'
    if (status === 'late') {
      dayStatus = 'late'
      daysLate++
    } else if (status === 'excused_late') {
      dayStatus = 'excused-late'
      daysLate++
    }

    days.push({
      date: dateStr,
      first_in: rec.first_in,
      last_out: rec.last_out,
      hours_worked: hours,
      regular_hours: regular,
      ot_hours: ot,
      premium_hours: premiumHrs,
      status: dayStatus,
      leave_type: null,
    })
  }

  // year/month describe the range's END — for a period spanning two months that is the
  // month it is paid in, matching how payroll runs label themselves.
  const [endYear, endMonth] = rangeEnd.split('-').map(Number)

  return {
    employee_id: employeeId,
    employee_name: emp.name,
    year: endYear,
    month: endMonth,
    start_date: rangeStart,
    end_date: rangeEnd,
    period_name: periodName,
    days,
    total_hours: round2(totalHours),
    total_regular_hours: round2(totalRegularHours),
    total_ot_hours: round2(totalOtHours),
    total_premium_hours: round2(totalPremiumHours),
    days_worked: daysWorked,
    days_late: daysLate,
    days_leave: daysLeave,
  }
}

/**
 * Exports a monthly attendance report to an Excel file using exceljs.
 * One row per employee × day, plus summary rows. Writes to outputDir and returns
 * the absolute file path + filename. The IPC layer resolves outputDir via
 * app.getPath('userData') — kept out of the service layer per the payslipPdf pattern.
 */
export async function exportMonthlyAttendanceExcel(
  db: Database.Database,
  year: number,
  month: number,
  outputDir: string,
): Promise<{ filePath: string; filename: string }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS = require('exceljs')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet(`Attendance ${year}-${String(month).padStart(2, '0')}`)

  sheet.columns = [
    { header: 'Employee ID', key: 'employee_id', width: 12 },
    { header: 'Employee Name', key: 'employee_name', width: 24 },
    { header: 'Date', key: 'date', width: 12 },
    { header: 'First In', key: 'first_in', width: 12 },
    { header: 'Last Out', key: 'last_out', width: 12 },
    { header: 'Hours Worked', key: 'hours_worked', width: 14 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Leave Type', key: 'leave_type', width: 12 },
  ]

  // Style header row
  sheet.getRow(1).font = { bold: true }
  sheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE6ECF7' }, // navy primary-50
  }

  // Get all active employees
  const employees = db.prepare(`
    SELECT id, name FROM employees WHERE status = 'active' ORDER BY name ASC
  `).all() as Array<{ id: number; name: string }>

  for (const emp of employees) {
    const calendar = getMonthlyCalendar(db, emp.id, year, month)
    for (const day of calendar.days) {
      sheet.addRow({
        employee_id: emp.id,
        employee_name: emp.name,
        date: day.date,
        first_in: day.first_in ? day.first_in.slice(11, 19) : '',
        last_out: day.last_out ? day.last_out.slice(11, 19) : '',
        hours_worked: day.hours_worked,
        status: day.status,
        leave_type: day.leave_type ?? '',
      })
    }
    // Summary row per employee
    sheet.addRow({
      employee_id: '',
      employee_name: `${emp.name} — TOTAL`,
      date: '',
      first_in: '',
      last_out: '',
      hours_worked: calendar.total_hours,
      status: `${calendar.days_worked}d worked, ${calendar.days_late} late, ${calendar.days_leave} leave`,
      leave_type: '',
    })
  }

  const filename = `attendance_${year}-${String(month).padStart(2, '0')}.xlsx`
  const filePath = `${outputDir}/${filename}`.replace(/\//g, require('path').sep)
  await workbook.xlsx.writeFile(filePath)
  return { filePath, filename }
}

