CREATE TABLE boat_jobs (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  network TEXT NOT NULL CHECK (network IN ('deny', 'standard')),
  command TEXT NOT NULL CHECK (length(command) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'succeeded', 'failed', 'cancelled')),
  sandbox_id TEXT,
  output TEXT NOT NULL DEFAULT '' CHECK (length(CAST(output AS BLOB)) <= 8192),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  PRIMARY KEY (org_id, user_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES members(org_id, user_id),
  CHECK (status <> 'running' OR sandbox_id IS NOT NULL),
  CHECK (active = 1 OR status NOT IN ('starting', 'running'))
);

CREATE UNIQUE INDEX boat_active_user ON boat_jobs(user_id) WHERE active = 1;
CREATE INDEX boat_history ON boat_jobs(org_id, user_id, created_at);
