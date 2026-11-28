-- Ridgeway disputes platform schema (spec 6.2 Data, 8.2, 8.3, FR-08).
-- Card numbers never stored: only platform tokens (tok_...).

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rw_app') THEN CREATE ROLE rw_app NOLOGIN; END IF;
END $$;

CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE cases (
  id text PRIMARY KEY,
  version integer NOT NULL,
  status text NOT NULL,
  queue text NOT NULL,
  network text NOT NULL,
  latest_safe_filing timestamptz NOT NULL,
  network_deadline timestamptz NOT NULL,
  pending_gate text,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX cases_queue_status ON cases (queue, status);
CREATE INDEX cases_safe_filing ON cases (latest_safe_filing) WHERE status NOT IN ('closed', 'withdrawn', 'handed_off_fraud', 'filed');

-- Row-level security: analysts see only their assigned queues; leads, approvers, admins and the
-- workflow see all (attribute set per transaction by the store).
ALTER TABLE cases ENABLE ROW LEVEL SECURITY;
CREATE POLICY cases_queue_scope ON cases
  USING (current_setting('app.all_queues', true) = 'on'
         OR queue = ANY (string_to_array(coalesce(current_setting('app.queues', true), ''), ',')))
  WITH CHECK (current_setting('app.all_queues', true) = 'on');

CREATE TABLE audit_events (
  seq bigserial PRIMARY KEY,
  id text NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  case_id text,
  batch_id text,
  actor_id text NOT NULL,
  actor_kind text NOT NULL,
  event_type text NOT NULL,
  gate text,
  rule_version text,
  data_version text,
  model_id text,
  model_role text,
  prompt_version text,
  payload jsonb NOT NULL,
  prev_hash text NOT NULL,
  hash text NOT NULL
);
CREATE INDEX audit_case ON audit_events (case_id, seq);
CREATE INDEX audit_type ON audit_events (event_type, at);

-- Immutable audit (spec 4 auditor story): no update, delete or truncate.
CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_events is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_immutable();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_events FOR EACH STATEMENT EXECUTE FUNCTION audit_immutable();

CREATE TABLE filing_batches (
  id text PRIMARY KEY,
  network text NOT NULL,
  business_date date NOT NULL,
  status text NOT NULL,
  state jsonb NOT NULL,
  updated_at timestamptz NOT NULL
);

-- Idempotent filing (spec 13): one file per batch key.
CREATE TABLE filing_files (
  batch_id text PRIMARY KEY,
  file_key text NOT NULL,
  content_sha256 text NOT NULL,
  item_count integer NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE approval_nonces (nonce text PRIMARY KEY, used_at timestamptz NOT NULL, kind text NOT NULL, subject text NOT NULL);

CREATE TABLE letter_outbox (
  letter_id text PRIMARY KEY,
  case_id text NOT NULL,
  template_id text NOT NULL,
  template_version integer NOT NULL,
  content text NOT NULL,
  content_sha256 text NOT NULL,
  approvers jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE kill_switches (
  capability text PRIMARY KEY,
  enabled boolean NOT NULL,
  updated_by text NOT NULL,
  approved_by text NOT NULL,
  updated_at timestamptz NOT NULL
);

-- Dual control for administrative actions (spec 8.2, 9.2, 9.4).
CREATE TABLE change_requests (
  id text PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL,
  status text NOT NULL,
  decided_by text,
  decided_at timestamptz,
  note text
);

CREATE TABLE rule_tables (
  version text PRIMARY KEY,
  effective_from date NOT NULL,
  payload jsonb NOT NULL,
  approved_by jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE templates (
  id text NOT NULL,
  version integer NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (id, version)
);

-- Prompt registry (spec 9.4).
CREATE TABLE prompt_versions (
  id text PRIMARY KEY,
  prompt_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('system', 'instruction')),
  team_queue text,
  version integer NOT NULL,
  text text NOT NULL,
  author text NOT NULL,
  reviewer text,
  eval_result jsonb,
  status text NOT NULL CHECK (status IN ('proposed', 'eval_failed', 'eval_passed', 'active', 'superseded', 'rejected', 'rolled_back')),
  effective_from timestamptz,
  created_at timestamptz NOT NULL,
  UNIQUE (prompt_id, team_queue, version)
);

-- Warehouse snapshot (nightly sync; JTBD 6 "Card management").
CREATE TABLE txn_snapshot (
  transaction_id text PRIMARY KEY,
  card_token text NOT NULL,
  customer_ref text NOT NULL,
  payload jsonb NOT NULL,
  data_version text NOT NULL,
  synced_at timestamptz NOT NULL
);
CREATE INDEX txn_card ON txn_snapshot (card_token);

CREATE TABLE email_intake (
  id text PRIMARY KEY,
  received_at timestamptz NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL
);

CREATE TABLE attachments (
  id text PRIMARY KEY,
  case_id text,
  email_id text,
  name text NOT NULL,
  kind text NOT NULL,
  object_key text,
  status text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE notifications (
  id text PRIMARY KEY,
  at timestamptz NOT NULL,
  audience text NOT NULL,
  case_id text,
  reason text NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON cases, filing_batches, kill_switches, change_requests, rule_tables, templates,
  prompt_versions, txn_snapshot, email_intake, attachments TO rw_app;
GRANT SELECT, INSERT ON audit_events, filing_files, approval_nonces, letter_outbox, notifications TO rw_app;
GRANT USAGE ON SEQUENCE audit_events_seq_seq TO rw_app;
