-- Scores are no longer locked each week. Every week is worked out from the tickets as they are now,
-- so a ticket approved after its week ended still counts. The saved weekly scores are not needed.
DROP TABLE IF EXISTS "tech_kpi_weekly_snapshot";
