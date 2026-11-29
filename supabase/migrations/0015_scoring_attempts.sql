-- 0015_scoring_attempts.sql
-- Count scoring attempts per call so automated retries (cron / jobs / webhook)
-- can stop after a fixed number instead of re-billing the model forever.
-- See MAX_AUTO_SCORING_ATTEMPTS in src/lib/scoring/run-scoring.ts.

alter table public.calls
  add column if not exists scoring_attempts int not null default 0;
