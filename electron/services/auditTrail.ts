// Audit trail for destructive or data-hiding actions (CLAUDE.md §5.8).
//
// Two concerns live here, deliberately apart:
//  1. WHO acted — the logged-in admin is known to the renderer, not to IPC handlers,
//     so the main process remembers it (set on login / session restore). Only the IPC
//     layer reads this; service functions receive the resolved id as a plain argument
//     so they stay free of hidden globals and remain testable.
//  2. WHAT happened — `recordAudit` writes an audit_log row. Services call it INSIDE
//     the same transaction as the mutation, so a destructive action can never commit
//     without its audit row (or the reverse).

import type Database from 'better-sqlite3'
import { logAuditEntry } from './admin'

/** audit_log.action is CHECK-limited to these values; widening it would need a table
 *  recreate, so destructive attendance actions reuse them and carry `details.kind`. */
export type AuditAction = 'create' | 'update' | 'delete'

let sessionAdminId: number | null = null

/** Called by the auth IPC handlers: login / restored session sets it, logout clears it. */
export function setActingAdminId(adminId: number | null): void {
  sessionAdminId = adminId
}

/**
 * Resolves who is performing a destructive action. The session value wins; failing that,
 * the single active admin (EZOffice is single-admin per installation). Throws rather than
 * guessing when it cannot attribute the action — an unattributed delete is exactly what
 * this exists to prevent.
 */
export function resolveActingAdminId(db: Database.Database): number {
  if (sessionAdminId !== null) return sessionAdminId

  const active = db.prepare('SELECT id FROM admin_users WHERE active = 1').all() as { id: number }[]
  if (active.length === 1) return active[0].id

  throw new Error(
    active.length === 0
      ? 'Cannot record this action: no active admin account exists.'
      : 'Cannot record this action: unable to tell which admin is logged in. Log out and log in again.',
  )
}

/**
 * Writes one audit row. Call inside the caller's transaction. `details` is serialized
 * to JSON; it should carry a `kind` so the Audit Log page can describe the entry.
 */
export function recordAudit(
  db: Database.Database,
  actorAdminId: number,
  action: AuditAction,
  tableName: string,
  recordId: number | null,
  details: Record<string, unknown>,
): void {
  logAuditEntry(db, actorAdminId, action, tableName, recordId, JSON.stringify(details))
}
