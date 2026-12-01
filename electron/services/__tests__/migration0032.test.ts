// Migration 0032 adds diagnostic columns to device_sync_log (docs/ATTENDANCE_SYNC_HARDENING_PLAN.md).
// It is additive-only by design (no table recreate — see the 0.2.9/0.2.10 incidents), so the
// property worth pinning is: a database that already holds sync history and attendance rows
// upgrades without touching any of them, and the old rows read back with NULL diagnostics.
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import path from 'node:path'
import fs from 'node:fs'
import { runMigrations } from '../../db/migrate'

const migrationsDir = path.resolve(process.cwd(), 'electron/db/migrations')
const MIGRATION = '0032_sync_diagnostics.sql'

function applyBefore(db: Database.Database, firstExcluded: string): void {
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) {
    if (file >= firstExcluded) break
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8')
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(sql)
        db.prepare('INSERT INTO schema_migrations (filename) VALUES (?)').run(file)
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
  }
}

describe('migration 0032 — sync diagnostics columns', () => {
  it('upgrades a populated database without changing existing rows', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    // Real installs reach 0032 through a schema_migrations table that already exists.
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime(\'now\')))')
    applyBefore(db, MIGRATION)

    db.prepare(`
      INSERT INTO device_sync_log (device_ip, started_at, inserted, skipped, errors_json)
      VALUES ('192.168.1.201', '2026-11-26T19:10:52', 0, 293, NULL)
    `).run()
    db.prepare(`INSERT INTO departments (id, name) VALUES (1, 'Ops')`).run()
    db.prepare(`
      INSERT INTO employees (id, employee_code, name, ic_number, department_id, status, date_joined)
      VALUES (2, 'EMP002', 'Employee 2', '900101-01-1234', 1, 'active', '2020-01-01')
    `).run()
    db.prepare(`
      INSERT INTO attendance_logs (employee_id, type, timestamp, source, created_at, updated_at)
      VALUES (2, 'in', '2026-11-26T08:58:44', 'device', datetime('now'), datetime('now'))
    `).run()

    runMigrations(db, migrationsDir)

    const old = db.prepare('SELECT * FROM device_sync_log WHERE id = 1').get() as Record<string, unknown>
    expect(old).toMatchObject({ device_ip: '192.168.1.201', inserted: 0, skipped: 293 })
    // Old rows predate the diagnostics, so they must read as "unknown", never as zero.
    for (const col of [
      'skip_breakdown_json', 'device_total', 'oldest_device_punch', 'newest_device_punch',
      'sync_from_override', 'watermark_before', 'watermark_after',
      'unseen_before_watermark_count', 'unseen_before_watermark_json',
    ]) {
      expect(old[col]).toBeNull()
    }
    expect(db.prepare('SELECT COUNT(*) AS c FROM attendance_logs').get()).toEqual({ c: 1 })
  })

  it('applies on a fresh database', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db, migrationsDir)
    const cols = (db.prepare(`SELECT name FROM pragma_table_info('device_sync_log')`).all() as { name: string }[]).map((c) => c.name)
    expect(cols).toEqual(expect.arrayContaining(['skip_breakdown_json', 'watermark_after', 'unseen_before_watermark_json']))
  })
})
