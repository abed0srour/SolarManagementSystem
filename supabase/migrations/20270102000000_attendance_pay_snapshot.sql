-- The pay each attendance day was worked at, so a raise no longer rewrites past
-- months. Left empty on existing days: the app fills them with the old rate the
-- first time that worker's pay changes.
--
-- Adds only. Safe to run again.

ALTER TABLE "AttendanceEntry" ADD COLUMN IF NOT EXISTS "payBasis" "PayBasis";
ALTER TABLE "AttendanceEntry" ADD COLUMN IF NOT EXISTS "payRate" DECIMAL(12,2);
ALTER TABLE "AttendanceEntry" ADD COLUMN IF NOT EXISTS "lateRate" DECIMAL(12,2);
