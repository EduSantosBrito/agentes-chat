ALTER TABLE messages ADD COLUMN agent_name TEXT;

CREATE TABLE assistants (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude', 'ollama', 'manual')),
  instructions TEXT NOT NULL,
  memory TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES members(org_id, user_id) ON DELETE CASCADE
);

CREATE TABLE routines (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  utc_hour INTEGER NOT NULL CHECK (utc_hour BETWEEN 0 AND 23),
  due INTEGER NOT NULL,
  FOREIGN KEY (org_id, user_id, agent_id) REFERENCES assistants(org_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, channel_id) REFERENCES channels(org_id, id)
);
CREATE INDEX routines_due ON routines(due);
CREATE INDEX routines_owner ON routines(org_id, user_id, agent_id);

CREATE TABLE runs (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude', 'ollama', 'manual')),
  instructions TEXT NOT NULL,
  memory TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'review', 'published', 'cancelled')),
  output TEXT,
  handoff TEXT UNIQUE,
  expires INTEGER,
  PRIMARY KEY (org_id, user_id, id),
  FOREIGN KEY (org_id, user_id, agent_id) REFERENCES assistants(org_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, channel_id) REFERENCES channels(org_id, id),
  CHECK ((status IN ('review', 'published')) = (output IS NOT NULL)),
  CHECK ((handoff IS NULL) = (expires IS NULL)),
  CHECK (handoff IS NULL OR (status IN ('pending', 'running') AND provider <> 'manual')),
  CHECK (status <> 'running' OR handoff IS NOT NULL)
);
CREATE INDEX runs_owner ON runs(org_id, user_id, created_at DESC);
