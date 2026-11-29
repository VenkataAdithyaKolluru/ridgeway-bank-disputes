-- Durable, ordered workflow effects. Effects are committed with the case/batch transition and
-- retried by the service after transient failures or process restarts.
CREATE TABLE workflow_effects (
  id text PRIMARY KEY,
  case_id text NOT NULL,
  case_version integer NOT NULL,
  ordinal integer NOT NULL,
  effect jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'processing', 'delivered')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (case_id, case_version, ordinal)
);
CREATE INDEX workflow_effects_pending ON workflow_effects (status, next_attempt_at, created_at);
GRANT SELECT, INSERT, UPDATE ON workflow_effects TO rw_app;
