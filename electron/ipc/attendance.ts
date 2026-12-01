// Attendance IPC handlers — thin handlers: validate input → call service → return result.
// Follows the exact same pattern as electron/ipc/masterData.ts.

import { ipcMain, app, shell } from 'electron'
import path from 'node:path'
import type Database from 'better-sqlite3'
import * as otReportService from '../services/otReport'
import {
  clockActionSchema,
  createAttendanceLogSchema,
  updateAttendanceLogSchema,
  createShiftSchema,
  updateShiftSchema,
  assignShiftSchema,
  validateClockSchema,
  createLeaveRequestSchema,
  leaveBalanceSchema,
  leaveListSchema,
  listLeaveEntitlementsSchema,
  upsertLeaveEntitlementSchema,
  initializeYearlyEntitlementsSchema,
  excuseLateSchema,
  lateReportSchema,
  breakReportSchema,
  monthlySummarySchema,
  exceptionListSchema,
  resolveExceptionSchema,
  dismissExceptionSchema,
  purgeAttendanceLogsSchema,
  computeExceptionsSchema,
  syncFromDeviceSchema,
  recomputeDeviceStatusesSchema,
  retypeDeviceLogsSchema,
} from '../../src/shared/types/inputs'
import * as attendanceService from '../services/attendance'
import { resolveActingAdminId } from '../services/auditTrail'
import * as exceptionService from '../services/attendanceExceptions'
import * as deviceService from '../services/attendanceDevice'
import * as processingService from '../services/attendanceProcessor'
import {
  triggerProcessingSchema,
} from '../../src/shared/types/inputs'

export function registerAttendanceHandlers(db: Database.Database): void {
  ipcMain.handle('attendance:list', async (_event, filters?: unknown) => {
    try {
      return attendanceService.listAttendanceLogs(
        db,
        filters as { employeeId?: number; dateFrom?: string; dateTo?: string } | undefined,
      )
    } catch (err) {
      throw new Error(`Failed to list attendance logs: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:listEligibleEmployees', async () => {
    try {
      return attendanceService.listAttendanceEligibleEmployees(db)
    } catch (err) {
      throw new Error(`Failed to list attendance-eligible employees: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:get', async (_event, id: number) => {
    try {
      return attendanceService.getAttendanceLogById(db, id)
    } catch (err) {
      throw new Error(`Failed to get attendance log ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getLastForEmployee', async (_event, employeeId: number) => {
    try {
      return attendanceService.getLastLogForEmployee(db, employeeId)
    } catch (err) {
      throw new Error(`Failed to get last log for employee ${employeeId}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:clockIn', async (_event, data: unknown) => {
    try {
      const input = clockActionSchema.parse(data)
      return attendanceService.clockIn(db, input.employee_id, input.timestamp)
    } catch (err) {
      throw new Error(`Failed to clock in: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:clockOut', async (_event, data: unknown) => {
    try {
      const input = clockActionSchema.parse(data)
      return attendanceService.clockOut(db, input.employee_id, input.timestamp)
    } catch (err) {
      throw new Error(`Failed to clock out: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:create', async (_event, data: unknown) => {
    try {
      const input = createAttendanceLogSchema.parse(data)
      return attendanceService.createManualLog(db, input)
    } catch (err) {
      throw new Error(`Failed to create attendance log: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:update', async (_event, id: number, data: unknown) => {
    try {
      const input = updateAttendanceLogSchema.parse(data)
      return attendanceService.updateAttendanceLog(db, id, input)
    } catch (err) {
      throw new Error(`Failed to update attendance log ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:delete', async (_event, id: number) => {
    try {
      return attendanceService.deleteAttendanceLog(db, id, resolveActingAdminId(db))
    } catch (err) {
      throw new Error(`Failed to delete attendance log ${id}: ${String(err)}`)
    }
  })

  // ── Phase C (C1): Shifts ──────────────────────────────

  ipcMain.handle('attendance:listShifts', async () => {
    try {
      return attendanceService.listShifts(db)
    } catch (err) {
      throw new Error(`Failed to list shifts: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getShiftById', async (_event, id: number) => {
    try {
      return attendanceService.getShiftById(db, id)
    } catch (err) {
      throw new Error(`Failed to get shift ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:createShift', async (_event, data: unknown) => {
    try {
      const input = createShiftSchema.parse(data)
      return attendanceService.createShift(db, input)
    } catch (err) {
      throw new Error(`Failed to create shift: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:updateShift', async (_event, id: number, data: unknown) => {
    try {
      const input = updateShiftSchema.parse(data)
      return attendanceService.updateShift(db, id, input)
    } catch (err) {
      throw new Error(`Failed to update shift ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:deleteShift', async (_event, id: number) => {
    try {
      return attendanceService.deleteShift(db, id)
    } catch (err) {
      throw new Error(`Failed to delete shift ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:assignShift', async (_event, data: unknown) => {
    try {
      const input = assignShiftSchema.parse(data)
      return attendanceService.assignShiftToEmployee(db, input.employee_id, input.shift_id)
    } catch (err) {
      throw new Error(`Failed to assign shift: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:validateClock', async (_event, data: unknown) => {
    try {
      const input = validateClockSchema.parse(data)
      return attendanceService.validateClockAgainstShift(db, input.employee_id, input.timestamp)
    } catch (err) {
      throw new Error(`Failed to validate clock: ${String(err)}`)
    }
  })

  // ── Phase C (C2): Leave ───────────────────────────────

  ipcMain.handle('attendance:getLeaveBalance', async (_event, data: unknown) => {
    try {
      const input = leaveBalanceSchema.parse(data)
      return attendanceService.getEmployeeLeaveBalance(db, input.employee_id, input.year)
    } catch (err) {
      throw new Error(`Failed to get leave balance: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:createLeaveRequest', async (_event, data: unknown) => {
    try {
      const input = createLeaveRequestSchema.parse(data)
      return attendanceService.createLeaveRequest(db, input)
    } catch (err) {
      throw new Error(`Failed to create leave request: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:approveLeave', async (_event, id: number) => {
    try {
      return attendanceService.approveLeave(db, id)
    } catch (err) {
      throw new Error(`Failed to approve leave ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:rejectLeave', async (_event, id: number) => {
    try {
      return attendanceService.rejectLeave(db, id)
    } catch (err) {
      throw new Error(`Failed to reject leave ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:listLeave', async (_event, filters?: unknown) => {
    try {
      const f = leaveListSchema.parse(filters ?? {})
      return attendanceService.listLeaveRecords(db, f)
    } catch (err) {
      throw new Error(`Failed to list leave records: ${String(err)}`)
    }
  })

  // ── Leave Entitlements (2026-07-15): company defaults + per-employee overrides ──

  ipcMain.handle('attendance:listLeaveEntitlements', async (_event, data: unknown) => {
    try {
      const input = listLeaveEntitlementsSchema.parse(data)
      return attendanceService.listLeaveEntitlements(db, input.year)
    } catch (err) {
      throw new Error(`Failed to list leave entitlements: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:upsertLeaveEntitlement', async (_event, data: unknown) => {
    try {
      const input = upsertLeaveEntitlementSchema.parse(data)
      return attendanceService.upsertLeaveEntitlement(db, input)
    } catch (err) {
      throw new Error(`Failed to set leave entitlement: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:initializeYearlyLeaveEntitlements', async (_event, data: unknown) => {
    try {
      const input = initializeYearlyEntitlementsSchema.parse(data)
      return attendanceService.initializeYearlyLeaveEntitlements(db, input.year)
    } catch (err) {
      throw new Error(`Failed to initialize leave entitlements: ${String(err)}`)
    }
  })

  // ── Phase C (C3): Late detection ──────────────────────

  ipcMain.handle('attendance:excuseLate', async (_event, data: unknown) => {
    try {
      const input = excuseLateSchema.parse(data)
      return attendanceService.excuseLateEntry(db, input.log_id)
    } catch (err) {
      throw new Error(`Failed to excuse late entry: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getLateReport', async (_event, data: unknown) => {
    try {
      const input = lateReportSchema.parse(data)
      return attendanceService.getLateReport(db, input.year, input.month)
    } catch (err) {
      throw new Error(`Failed to get late report: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getBreakReport', async (_event, data: unknown) => {
    try {
      const input = breakReportSchema.parse(data)
      return attendanceService.getBreakReport(db, input.year, input.month)
    } catch (err) {
      throw new Error(`Failed to get break report: ${String(err)}`)
    }
  })

  // ── Phase C (C4): Monthly calendar + Excel export ─────

  ipcMain.handle('attendance:getMonthlyCalendar', async (_event, data: unknown) => {
    try {
      const input = monthlySummarySchema.parse(data)
      return attendanceService.getMonthlyCalendar(db, input.employee_id, input.year, input.month)
    } catch (err) {
      throw new Error(`Failed to get monthly calendar: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:exportMonthly', async (_event, data: unknown) => {
    try {
      const input = lateReportSchema.parse(data)
      // Output dir: <userData>/exports/attendance — keeps Electron-specific path
      // resolution out of the service layer (same pattern as payslipPdf).
      const outputDir = path.join(app.getPath('userData'), 'exports', 'attendance')
      const result = await attendanceService.exportMonthlyAttendanceExcel(
        db,
        input.year,
        input.month,
        outputDir,
      )
      // Open the generated file for the admin — mirrors the payslip PDF flow.
      await shell.openPath(result.filePath)
      return result
    } catch (err) {
      throw new Error(`Failed to export monthly attendance: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getPeriodCalendar', async (_event, data: unknown) => {
    try {
      const d = data as { employee_id: number; payroll_period_id: number }
      return attendanceService.getPeriodCalendar(db, d.employee_id, d.payroll_period_id)
    } catch (err) {
      throw new Error(`Failed to get period attendance calendar: ${String(err)}`)
    }
  })

  // ── OT Report (per employee, per day, for one payroll period) ──

  ipcMain.handle('attendance:getOtReport', async (_event, payrollPeriodId: number) => {
    try {
      return otReportService.getOtReport(db, payrollPeriodId)
    } catch (err) {
      throw new Error(`Failed to build OT report for period ${payrollPeriodId}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:exportOtReport', async (_event, payrollPeriodId: number) => {
    try {
      // Same Electron-path-stays-out-of-the-service pattern as exportMonthly above.
      const outputDir = path.join(app.getPath('userData'), 'exports', 'attendance')
      const result = await otReportService.exportOtReportExcel(db, payrollPeriodId, outputDir)
      await shell.openPath(result.filePath)
      return result
    } catch (err) {
      throw new Error(`Failed to export OT report for period ${payrollPeriodId}: ${String(err)}`)
    }
  })

  // ── Sync overhaul — device info + exceptions (H2/H3/H4) ──

  ipcMain.handle('attendance:syncFromDevice', async (_event, data?: unknown) => {
    try {
      const input = syncFromDeviceSchema.parse(data ?? {})
      const settings = db.prepare(`
        SELECT device_ip, device_port FROM payroll_settings WHERE id = 1
      `).get() as { device_ip: string | null; device_port: number } | undefined

      if (!settings?.device_ip) {
        throw new Error('Device IP not configured. Configure in Device Settings first.')
      }

      const port = settings.device_port || 4370
      const syncFromOverride = input.syncFrom ? `${input.syncFrom}T00:00:00` : null
      return await attendanceService.syncFromDeviceEthernet(db, settings.device_ip, port, syncFromOverride, resolveActingAdminId(db))
    } catch (err) {
      throw new Error(`Device sync failed: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:recomputeDeviceStatuses', async (_event, data?: unknown) => {
    try {
      const input = recomputeDeviceStatusesSchema.parse(data ?? {})
      return attendanceService.recomputeDeviceLogStatuses(db, input.dateFrom, input.dateTo)
    } catch (err) {
      throw new Error(`Failed to recompute attendance statuses: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:retypeDeviceLogs', async (_event, data?: unknown) => {
    try {
      const input = retypeDeviceLogsSchema.parse(data ?? {})
      return attendanceService.retypeDeviceLogs(db, input)
    } catch (err) {
      throw new Error(`Failed to repair device log IN/OUT types: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:countLogsForPurge', async (_event, data: unknown) => {
    try {
      const input = purgeAttendanceLogsSchema.parse(data)
      return { count: attendanceService.countAttendanceLogsForPurge(db, input.dateFrom, input.dateTo, input.source) }
    } catch (err) {
      throw new Error(`Failed to count attendance logs: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:purgeLogs', async (_event, data: unknown) => {
    try {
      const input = purgeAttendanceLogsSchema.parse(data)
      return attendanceService.purgeAttendanceLogs(
        db, input.dateFrom, input.dateTo, input.source, input.resyncMode, resolveActingAdminId(db),
      )
    } catch (err) {
      throw new Error(`Failed to purge attendance logs: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:testDevice', async (_event) => {
    try {
      const settings = db.prepare(`
        SELECT device_ip, device_port FROM payroll_settings WHERE id = 1
      `).get() as { device_ip: string | null; device_port: number } | undefined

      if (!settings?.device_ip) {
        return {
          ok: false,
          deviceName: null,
          serial: null,
          userCount: null,
          logCount: null,
          error: 'Device IP not configured. Save device settings first.',
          clockDriftSeconds: null,
          clockDriftWarning: null,
        }
      }

      return await deviceService.testDeviceConnection(settings.device_ip, settings.device_port || 4370)
    } catch (err) {
      throw new Error(`Device test failed: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getDeviceUsers', async (_event) => {
    try {
      const settings = db.prepare(`
        SELECT device_ip, device_port FROM payroll_settings WHERE id = 1
      `).get() as { device_ip: string | null; device_port: number } | undefined

      if (!settings?.device_ip) {
        throw new Error('Device IP not configured. Configure in Device Settings first.')
      }

      return await deviceService.getDeviceUsers(settings.device_ip, settings.device_port || 4370)
    } catch (err) {
      throw new Error(`Failed to get device users: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:setDeviceTime', async (_event) => {
    try {
      const settings = db.prepare(`
        SELECT device_ip, device_port FROM payroll_settings WHERE id = 1
      `).get() as { device_ip: string | null; device_port: number } | undefined

      if (!settings?.device_ip) {
        return { ok: false, error: 'Device IP not configured.' }
      }

      return await deviceService.setDeviceTime(settings.device_ip, settings.device_port || 4370)
    } catch (err) {
      throw new Error(`Failed to set device time: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getLastSyncLog', async (_event) => {
    try {
      return deviceService.getLastSyncLog(db)
    } catch (err) {
      throw new Error(`Failed to get last sync log: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:computeExceptions', async (_event, data: unknown) => {
    try {
      const input = computeExceptionsSchema.parse(data)
      return exceptionService.computeAttendanceExceptions(db, input.year, input.month)
    } catch (err) {
      throw new Error(`Failed to compute attendance exceptions: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:listExceptions', async (_event, data: unknown) => {
    try {
      const input = exceptionListSchema.parse(data)
      return exceptionService.listAttendanceExceptions(db, input)
    } catch (err) {
      throw new Error(`Failed to list attendance exceptions: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:resolveException', async (_event, data: unknown) => {
    try {
      const input = resolveExceptionSchema.parse(data)
      return exceptionService.resolveAttendanceException(db, input.id, input.note)
    } catch (err) {
      throw new Error(`Failed to resolve exception: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:dismissException', async (_event, data: unknown) => {
    try {
      const input = dismissExceptionSchema.parse(data)
      return exceptionService.dismissAttendanceException(db, input.id, input.note)
    } catch (err) {
      throw new Error(`Failed to dismiss exception: ${String(err)}`)
    }
  })

  // ── Phase 3: Processing Engine ──────────────────────────

  ipcMain.handle('attendance:triggerProcessing', async (_event, data: unknown) => {
    try {
      const input = triggerProcessingSchema.parse(data)
      return processingService.triggerProcessing(db, input.payroll_period_id, input.employee_ids)
    } catch (err) {
      throw new Error(`Failed to trigger attendance processing: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:listProcessingRuns', async (_event, payrollPeriodId: number) => {
    try {
      return processingService.listProcessingRuns(db, payrollPeriodId)
    } catch (err) {
      throw new Error(`Failed to list processing runs: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getProcessingRun', async (_event, id: number) => {
    try {
      return processingService.getProcessingRun(db, id)
    } catch (err) {
      throw new Error(`Failed to get processing run ${id}: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getDailyRecords', async (_event, employeeId: number, dateFrom: string, dateTo: string) => {
    try {
      return processingService.getDailyRecords(db, employeeId, dateFrom, dateTo)
    } catch (err) {
      throw new Error(`Failed to get daily records: ${String(err)}`)
    }
  })

  ipcMain.handle('attendance:getDailyRecordsByPeriod', async (_event, payrollPeriodId: number, employeeId?: number) => {
    try {
      return processingService.getDailyRecordsByPeriod(db, payrollPeriodId, employeeId)
    } catch (err) {
      throw new Error(`Failed to get daily records by period: ${String(err)}`)
    }
  })
}
