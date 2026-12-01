// Explains the last device sync: why punches were skipped, and which punches the sync
// cut-off dropped even though EZOffice has no record of them (possibly lost punches).
// Exists because a bare "N skipped" made a real missing-punch incident impossible to
// diagnose — see docs/ATTENDANCE_SYNC_HARDENING_PLAN.md.

import { useIpcQuery } from '@/shared/hooks/useIpcQuery'
import type { DeviceSyncLog, Employee, SkipBreakdown, UnseenPunch } from '@/shared/types/entities'
import { SKIP_REASON_LABEL } from './constants'

interface SyncDiagnosticsProps {
  log: DeviceSyncLog
}

/**
 * The columns are JSON written by this app. A malformed value (hand-edited database, a
 * future format change) must not blank the whole Device Settings page, so it degrades to
 * "no detail available" — the headline counts above it are still shown.
 */
function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function formatPunch(timestamp: string): string {
  const d = new Date(timestamp)
  return Number.isNaN(d.getTime()) ? timestamp : d.toLocaleString()
}

export function SyncDiagnostics({ log }: SyncDiagnosticsProps) {
  const { data: employees = [] } = useIpcQuery<Employee[]>(['employees'], () => window.api.employees.list())

  const breakdown = parseJson<SkipBreakdown>(log.skip_breakdown_json)
  const unseen = parseJson<UnseenPunch[]>(log.unseen_before_watermark_json) ?? []
  const unseenCount = log.unseen_before_watermark_count ?? 0

  // Rows written before migration 0032 have none of these fields.
  if (!breakdown && unseenCount === 0 && log.device_total === null) return null

  const nameOf = (employeeId: number): string =>
    employees.find((e) => e.id === employeeId)?.name ?? `Employee #${employeeId}`

  const reasons = breakdown
    ? (Object.keys(SKIP_REASON_LABEL) as Array<keyof SkipBreakdown>).filter((key) => breakdown[key] > 0)
    : []
  const earliestUnseen = unseen[0]?.timestamp.slice(0, 10)

  return (
    <div className="space-y-2 rounded-md border border-neutral-200 p-3 text-xs text-neutral-600">
      {log.device_total !== null && (
        <p>
          Device returned <span className="font-medium">{log.device_total}</span> record(s)
          {log.oldest_device_punch && log.newest_device_punch && (
            <> from {formatPunch(log.oldest_device_punch)} to {formatPunch(log.newest_device_punch)}</>
          )}
          .
        </p>
      )}

      {log.sync_from_override && (
        <p>
          "Sync from" was used: <span className="font-medium">{formatPunch(log.sync_from_override)}</span> (the
          stored cut-off was bypassed for this run).
        </p>
      )}

      {reasons.length > 0 && breakdown && (
        <div>
          <p className="font-medium text-neutral-700">Skipped, by reason</p>
          <ul className="mt-1 space-y-0.5">
            {reasons.map((key) => (
              <li key={key} className="flex justify-between gap-4">
                <span>{SKIP_REASON_LABEL[key]}</span>
                <span className="tabular-nums font-medium">{breakdown[key]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {unseenCount > 0 && (
        <div className="rounded-sm bg-warning-50 p-2 text-warning-700">
          <p className="font-medium">
            {unseenCount} punch(es) on the device are older than the sync cut-off but are NOT in EZOffice.
          </p>
          <p className="mt-1">
            These may be lost punches — for example the device clock was wrong when they were made. If you
            purged this date range on purpose, you can ignore them.
          </p>
          <ul className="mt-1 list-disc pl-4">
            {unseen.map((p) => (
              <li key={`${p.employeeId}-${p.timestamp}`}>
                {nameOf(p.employeeId)} — {formatPunch(p.timestamp)}
              </li>
            ))}
            {unseenCount > unseen.length && <li>…and {unseenCount - unseen.length} more</li>}
          </ul>
          {earliestUnseen && (
            <p className="mt-1">
              To import them, set <span className="font-medium">Sync from</span> to {earliestUnseen} and run Sync
              Now.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
