// Turns an audit_log row into text an admin can read. Pure functions, no React.
// The `kind` values are written by electron/services/attendance.ts (see
// docs/ATTENDANCE_SYNC_HARDENING_PLAN.md §4.2); keep the two in step.

import type { AuditEntry } from '@/shared/types/api'

export const AUDIT_KIND = {
  SINGLE_DELETE: 'single_delete',
  BULK_PURGE: 'bulk_purge',
  DEVICE_SYNC: 'device_sync',
} as const

/** Longest raw-JSON fallback shown inline; the full text is one click away in the modal. */
const FALLBACK_PREVIEW_CHARS = 80

/**
 * audit_log.timestamp is written by SQLite's datetime('now'), i.e. UTC with no zone
 * marker ("2026-12-01 02:34:31"). `new Date()` would read that as LOCAL time, putting
 * every entry hours off — misleading when the whole point of this page is "when did
 * this happen".
 */
export function parseAuditTimestamp(timestamp: string): Date {
  return new Date(`${timestamp.replace(' ', 'T')}Z`)
}

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    // Older/foreign rows may hold plain text; the caller falls back to showing it raw.
    return null
  }
}

/** Pretty-printed details for the modal; raw text if it is not JSON. */
export function formatAuditDetails(raw: string | null): string {
  if (!raw) return ''
  const parsed = parseDetails(raw)
  return parsed ? JSON.stringify(parsed, null, 2) : raw
}

/** One-line description for the table. */
export function describeAudit(entry: AuditEntry): string {
  if (!entry.details) return '—'
  const d = parseDetails(entry.details)

  if (d?.kind === AUDIT_KIND.SINGLE_DELETE) {
    const row = d.row as { type?: string; timestamp?: string; source?: string; employee_name?: string } | undefined
    return `Deleted log #${entry.record_id}: ${row?.employee_name ?? 'employee'} ${row?.type?.toUpperCase() ?? ''} at ${row?.timestamp ?? '?'} (${row?.source ?? '?'})`
  }
  if (d?.kind === AUDIT_KIND.BULK_PURGE) {
    return `Purged ${String(d.deleted)} ${String(d.source)} log(s), ${String(d.dateFrom)} → ${String(d.dateTo)}; sync cut-off ${String(d.watermarkBefore ?? 'none')} → ${String(d.watermarkAfter ?? 'none')}`
  }
  if (d?.kind === AUDIT_KIND.DEVICE_SYNC) {
    const from = d.syncFromOverride ? `, Sync from ${String(d.syncFromOverride)}` : ''
    return `Device sync: ${String(d.inserted)} inserted, ${String(d.skipped)} skipped${from}`
  }

  const text = d ? JSON.stringify(d) : entry.details
  return text.length > FALLBACK_PREVIEW_CHARS ? `${text.slice(0, FALLBACK_PREVIEW_CHARS)}…` : text
}
