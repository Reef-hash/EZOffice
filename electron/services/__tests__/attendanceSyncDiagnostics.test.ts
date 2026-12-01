// Coverage for docs/ATTENDANCE_SYNC_HARDENING_PLAN.md (2026-12-02).
// Background: a client's punches for 27/28 Nov went missing and nothing in the database
// could say why — device_sync_log.skipped lumped six reasons together, the watermark
// dropped punches silently, purge moved the watermark even when it deleted nothing, and
// deletes left no trace. These tests pin the replacement behaviour.
import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import path from 'node:path'
import { runMigrations } from '../../db/migrate'
import {
  ingestDeviceRecords,
  deleteAttendanceLog,
  purgeAttendanceLogs,
  createManualLog,
  updateAttendanceLog,
} from '../attendance'
import { resolveActingAdminId, setActingAdminId } from '../auditTrail'

function makeDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db, path.resolve(process.cwd(), 'electron/db/migrations'))
  db.prepare(`INSERT INTO admin_users (id, username, password_hash) VALUES (1, 'admin', 'x')`).run()
  db.prepare(`INSERT INTO departments (id, name) VALUES (1, 'Ops')`).run()
  db.prepare(`
    INSERT INTO employees (id, employee_code, name, ic_number, department_id, status, date_joined, device_user_id)
    VALUES (2, 'EMP002', 'Employee 2', '900101-01-1234', 1, 'active', '2020-01-01', '2')
  `).run()
  return db
}

function insertLog(
  db: Database.Database,
  type: 'in' | 'out',
  timestamp: string,
  source: 'manual' | 'device' = 'manual',
): number {
  return db.prepare(`
    INSERT INTO attendance_logs (employee_id, type, timestamp, source, created_at, updated_at)
    VALUES (2, ?, ?, ?, datetime('now'), datetime('now'))
  `).run(type, timestamp, source).lastInsertRowid as number
}

function setWatermark(db: Database.Database, value: string | null): void {
  db.prepare('UPDATE payroll_settings SET device_last_synced_at = ? WHERE id = 1').run(value)
}

function getWatermark(db: Database.Database): string | null {
  return (db.prepare('SELECT device_last_synced_at AS w FROM payroll_settings WHERE id = 1').get() as { w: string | null }).w
}

/** Naive local ISO, the representation attendance_logs stores. */
function localISO(offsetMinutes: number): string {
  const d = new Date(Date.now() + offsetMinutes * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const ctx = (over: Partial<Parameters<typeof ingestDeviceRecords>[2]> = {}) => ({
  deviceIp: '192.168.1.201',
  startedAt: '2026-12-01T10:10:00',
  storedWatermark: null as string | null,
  syncFromOverride: null as string | null,
  debounceMinutes: 2,
  actorAdminId: 1,
  ...over,
})

describe('ingestDeviceRecords — why punches were skipped', () => {
  let db: Database.Database
  beforeEach(() => { db = makeDb() })

  it('counts every skip under exactly one reason and the reasons sum to skipped', () => {
    insertLog(db, 'in', '2026-11-20T09:00:10') // matches the 11-20 device punch → duplicate-of-watermark case
    insertLog(db, 'in', '2026-11-28T08:50:20') // matches the 11-28 punch → dedup at insert time

    const raw = [
      { user_id: 2, record_time: '2026-11-20T09:00:00' },  // before watermark, row exists → not "lost"
      { user_id: 2, record_time: '2026-11-21T09:00:00' },  // before watermark, NO row → possibly lost
      { record_time: '2026-11-27T09:00:00' },              // no user id
      { user_id: 2, record_time: 'garbage' },              // unparseable
      { user_id: 99, record_time: '2026-11-27T09:00:00' }, // unmapped device user
      { user_id: 2, record_time: '2026-11-27T08:55:00' },  // inserted
      { user_id: 2, record_time: '2026-11-27T08:55:30' },  // debounced (< 2 min after the previous)
      { user_id: 2, record_time: '2026-11-28T08:50:00' },  // duplicate of the manual row ±60 s
    ]

    const result = ingestDeviceRecords(db, raw, ctx({ storedWatermark: '2026-11-26T18:03:24' }))

    expect(result.skipBreakdown).toEqual({
      beforeWatermark: 2,
      noUserId: 1,
      unparseable: 1,
      unmapped: 1,
      debounced: 1,
      duplicate: 1,
    })
    expect(result.inserted).toBe(1)
    expect(result.skipped).toBe(7)
    expect(result.unseenBeforeWatermarkCount).toBe(1)
  })

  it('persists the diagnostics on the sync log row', () => {
    const raw = [
      { user_id: 2, record_time: '2026-11-21T09:00:00' }, // dropped by watermark, no row
      { user_id: 2, record_time: '2026-11-27T08:55:00' }, // inserted
    ]
    const result = ingestDeviceRecords(db, raw, ctx({
      storedWatermark: '2026-11-26T18:03:24',
      syncFromOverride: null,
    }))

    const row = db.prepare('SELECT * FROM device_sync_log WHERE id = ?').get(result.syncLogId) as Record<string, unknown>
    expect(row.device_total).toBe(2)
    expect(row.oldest_device_punch).toBe('2026-11-21T09:00:00')
    expect(row.newest_device_punch).toBe('2026-11-27T08:55:00')
    expect(row.watermark_before).toBe('2026-11-26T18:03:24')
    expect(row.watermark_after).toBe('2026-11-27T08:55:00') // advanced to the newest inserted punch
    expect(row.unseen_before_watermark_count).toBe(1)
    expect(JSON.parse(row.unseen_before_watermark_json as string)).toEqual([
      { employeeId: 2, timestamp: '2026-11-21T09:00:00' },
    ])
    expect(JSON.parse(row.skip_breakdown_json as string).beforeWatermark).toBe(1)
  })

  it('does not report a watermark-dropped punch as lost when a row already exists within ±60 s', () => {
    insertLog(db, 'in', '2026-11-21T09:00:40')
    const result = ingestDeviceRecords(
      db,
      [{ user_id: 2, record_time: '2026-11-21T09:00:00' }],
      ctx({ storedWatermark: '2026-11-26T18:03:24' }),
    )
    expect(result.unseenBeforeWatermarkCount).toBe(0)
  })

  it('records the "Sync from" override and lets a punch before the stored watermark through', () => {
    const result = ingestDeviceRecords(
      db,
      [{ user_id: 2, record_time: '2026-11-27T08:55:00' }],
      ctx({ storedWatermark: '2026-11-30T23:59:59', syncFromOverride: '2026-11-27T00:00:00' }),
    )

    expect(result.inserted).toBe(1)
    expect(result.skipBreakdown.beforeWatermark).toBe(0)
    const row = db.prepare('SELECT sync_from_override, watermark_before FROM device_sync_log WHERE id = ?')
      .get(result.syncLogId) as { sync_from_override: string; watermark_before: string }
    expect(row.sync_from_override).toBe('2026-11-27T00:00:00')
    expect(row.watermark_before).toBe('2026-11-30T23:59:59') // the stored one, not the override
  })

  it('does not advance the watermark while a device user is unmapped', () => {
    setWatermark(db, '2026-11-26T18:03:24')
    ingestDeviceRecords(
      db,
      [
        { user_id: 2, record_time: '2026-11-27T08:55:00' },
        { user_id: 99, record_time: '2026-11-27T09:00:00' },
      ],
      ctx({ storedWatermark: '2026-11-26T18:03:24' }),
    )
    expect(getWatermark(db)).toBe('2026-11-26T18:03:24')
  })

  it('writes an audit row for the sync, attributed to the acting admin', () => {
    const result = ingestDeviceRecords(
      db,
      [{ user_id: 2, record_time: '2026-11-27T08:55:00' }],
      ctx({ syncFromOverride: '2026-11-27T00:00:00' }),
    )
    const audit = db.prepare(`SELECT * FROM audit_log WHERE table_name = 'device_sync_log'`).get() as {
      admin_id: number; action: string; record_id: number; details: string
    }
    expect(audit.admin_id).toBe(1)
    expect(audit.action).toBe('create')
    expect(audit.record_id).toBe(result.syncLogId)
    const details = JSON.parse(audit.details)
    expect(details.kind).toBe('device_sync')
    expect(details.syncFromOverride).toBe('2026-11-27T00:00:00')
    expect(details.inserted).toBe(1)
  })
})

describe('deleting logs leaves a trace', () => {
  let db: Database.Database
  beforeEach(() => { db = makeDb() })

  it('single delete writes an audit row holding the full deleted row', () => {
    const id = insertLog(db, 'in', '2026-11-27T08:55:00', 'device')
    deleteAttendanceLog(db, id, 1)

    expect(db.prepare('SELECT COUNT(*) AS c FROM attendance_logs WHERE id = ?').get(id)).toEqual({ c: 0 })
    const audit = db.prepare(`SELECT * FROM audit_log WHERE action = 'delete'`).get() as {
      admin_id: number; table_name: string; record_id: number; details: string
    }
    expect(audit.table_name).toBe('attendance_logs')
    expect(audit.record_id).toBe(id)
    const details = JSON.parse(audit.details)
    expect(details.kind).toBe('single_delete')
    expect(details.row).toMatchObject({ id, employee_id: 2, type: 'in', timestamp: '2026-11-27T08:55:00', source: 'device' })
  })

  it('does not delete when the audit row cannot be written (no unaudited deletes)', () => {
    const id = insertLog(db, 'in', '2026-11-27T08:55:00', 'device')
    expect(() => deleteAttendanceLog(db, id, 999)).toThrow() // admin 999 does not exist → FK failure
    expect(db.prepare('SELECT COUNT(*) AS c FROM attendance_logs WHERE id = ?').get(id)).toEqual({ c: 1 })
  })

  it('bulk purge records range, source, mode, watermark before/after and every deleted row', () => {
    insertLog(db, 'in', '2026-11-27T08:55:00', 'device')
    insertLog(db, 'out', '2026-11-27T18:00:00', 'device')
    insertLog(db, 'in', '2026-11-30T09:00:00', 'manual') // outside the purged range
    setWatermark(db, '2026-11-26T18:03:24')

    const { deleted } = purgeAttendanceLogs(db, '2026-11-27', '2026-11-28', 'device', 'skip-range', 1)
    expect(deleted).toBe(2)

    const audit = db.prepare(`SELECT details FROM audit_log WHERE action = 'delete'`).get() as { details: string }
    const details = JSON.parse(audit.details)
    expect(details).toMatchObject({
      kind: 'bulk_purge',
      dateFrom: '2026-11-27',
      dateTo: '2026-11-28',
      source: 'device',
      resyncMode: 'skip-range',
      deleted: 2,
      watermarkBefore: '2026-11-26T18:03:24',
      watermarkAfter: '2026-11-28T23:59:59',
    })
    expect(details.rows).toHaveLength(2)
    expect(details.rows.map((r: { timestamp: string }) => r.timestamp)).toEqual([
      '2026-11-27T08:55:00',
      '2026-11-27T18:00:00',
    ])
  })

  it('a purge that deletes nothing still records that it moved the watermark', () => {
    setWatermark(db, '2026-11-26T18:03:24')
    const { deleted } = purgeAttendanceLogs(db, '2026-11-27', '2026-11-30', 'device', 'skip-range', 1)
    expect(deleted).toBe(0)

    const details = JSON.parse(
      (db.prepare(`SELECT details FROM audit_log WHERE action = 'delete'`).get() as { details: string }).details,
    )
    expect(details.deleted).toBe(0)
    expect(details.watermarkBefore).toBe('2026-11-26T18:03:24')
    expect(details.watermarkAfter).toBe('2026-11-30T23:59:59')
  })

  it('a manual-only purge does not touch the watermark', () => {
    setWatermark(db, '2026-11-26T18:03:24')
    purgeAttendanceLogs(db, '2026-11-27', '2026-11-30', 'manual', 'skip-range', 1)
    expect(getWatermark(db)).toBe('2026-11-26T18:03:24')
  })
})

describe('future-dated manual punches are rejected', () => {
  let db: Database.Database
  beforeEach(() => { db = makeDb() })

  it('rejects a manual log in the future and names the value entered', () => {
    const future = localISO(60 * 24)
    expect(() =>
      createManualLog(db, { employee_id: 2, type: 'in', timestamp: future, note: 'typo' }),
    ).toThrow(new RegExp(`${future}.*future`))
  })

  it('accepts a punch within the clock-skew tolerance and one in the past', () => {
    expect(() =>
      createManualLog(db, { employee_id: 2, type: 'in', timestamp: localISO(-120), note: 'past' }),
    ).not.toThrow()
    // alternates with the IN above, and sits 3 min ahead of "now" — inside the 5 min tolerance
    expect(() =>
      createManualLog(db, { employee_id: 2, type: 'out', timestamp: localISO(3), note: 'skew' }),
    ).not.toThrow()
  })

  it('rejects a punch just beyond the tolerance', () => {
    expect(() =>
      createManualLog(db, { employee_id: 2, type: 'in', timestamp: localISO(10), note: 'too far' }),
    ).toThrow(/future/)
  })

  it('rejects editing a log INTO the future but still lets its note be edited', () => {
    const id = insertLog(db, 'in', localISO(60 * 24)) // an already-stored future row (e.g. the old typo)
    expect(() => updateAttendanceLog(db, id, { note: 'fixing later' })).not.toThrow()
    expect(() => updateAttendanceLog(db, id, { timestamp: localISO(60 * 48) })).toThrow(/future/)
    expect(() => updateAttendanceLog(db, id, { timestamp: '2026-11-27T08:55:00' })).not.toThrow()
  })
})

describe('resolveActingAdminId', () => {
  let db: Database.Database
  beforeEach(() => {
    db = makeDb()
    setActingAdminId(null)
  })

  it('prefers the session admin', () => {
    db.prepare(`INSERT INTO admin_users (id, username, password_hash) VALUES (2, 'other', 'x')`).run()
    setActingAdminId(2)
    expect(resolveActingAdminId(db)).toBe(2)
    setActingAdminId(null)
  })

  it('falls back to the single active admin', () => {
    expect(resolveActingAdminId(db)).toBe(1)
  })

  it('refuses to guess when it cannot tell who acted', () => {
    db.prepare(`INSERT INTO admin_users (id, username, password_hash) VALUES (2, 'other', 'x')`).run()
    expect(() => resolveActingAdminId(db)).toThrow(/log out and log in again/i)

    db.prepare('UPDATE admin_users SET active = 0').run()
    expect(() => resolveActingAdminId(db)).toThrow(/no active admin/i)
  })
})
