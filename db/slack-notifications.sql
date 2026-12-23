-- Optional Slack notification outbox for an existing scheduled-audits database.
-- Run after db/scheduled-audits.sql in the same Neon database and branch.
-- No existing runs are backfilled. Safe to rerun; does not store the webhook secret.
CREATE TABLE IF NOT EXISTS hanks_audit.slack_notifications (
  run_id uuid PRIMARY KEY REFERENCES hanks_audit.runs(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  last_error text
);
CREATE INDEX IF NOT EXISTS slack_notifications_pending ON hanks_audit.slack_notifications(next_attempt_at) WHERE status='pending';
