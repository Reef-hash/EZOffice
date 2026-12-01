-- 0032_sync_diagnostics.sql
-- Makes device sync diagnosable after the fact. See docs/ATTENDANCE_SYNC_HARDENING_PLAN.md.
--
-- Why: a client's missing punches could not be explained because
-- device_sync_log.skipped lumped six different skip reasons into one number and
-- nothing recorded the "Sync from" override or the watermark used.
--
-- Additive only (plain ADD COLUMN, nullable). Deliberately NOT recreating any table
-- and NOT touching audit_log's CHECK constraint — see the 0.2.9/0.2.10 incidents in
-- CLAUDE.md for why table-recreate migrations are avoided here.

ALTER TABLE device_sync_log ADD COLUMN skip_breakdown_json TEXT;   -- JSON: why punches were skipped, by reason
ALTER TABLE device_sync_log ADD COLUMN device_total INTEGER;       -- records the device returned this run
ALTER TABLE device_sync_log ADD COLUMN oldest_device_punch TEXT;   -- min parsed punch timestamp seen
ALTER TABLE device_sync_log ADD COLUMN newest_device_punch TEXT;   -- max parsed punch timestamp seen
ALTER TABLE device_sync_log ADD COLUMN sync_from_override TEXT;    -- "Sync from" cutoff used, NULL if none
ALTER TABLE device_sync_log ADD COLUMN watermark_before TEXT;      -- stored watermark when the run started
ALTER TABLE device_sync_log ADD COLUMN watermark_after TEXT;       -- stored watermark when the run ended

-- Punches the watermark dropped that have NO matching row in attendance_logs (±60 s):
-- candidates for "lost" punches. Count is exact; the JSON list is capped to 20 entries.
ALTER TABLE device_sync_log ADD COLUMN unseen_before_watermark_count INTEGER;
ALTER TABLE device_sync_log ADD COLUMN unseen_before_watermark_json TEXT;
