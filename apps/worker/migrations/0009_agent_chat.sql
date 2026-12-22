CREATE TABLE channel_agents (
  id TEXT PRIMARY KEY NOT NULL,
  org_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  instructions TEXT NOT NULL,
  follow INTEGER NOT NULL CHECK (follow IN (0, 1)),
  since_seq INTEGER NOT NULL,
  UNIQUE (org_id, channel_id),
  FOREIGN KEY (org_id, channel_id) REFERENCES channels(org_id, id),
  FOREIGN KEY (org_id, user_id, agent_id) REFERENCES assistants(org_id, user_id, id) ON DELETE CASCADE
);

CREATE TABLE agent_turns (
  seq INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  agent_id TEXT,
  channel_id TEXT,
  link_id TEXT,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  reply TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  started_at INTEGER,
  sandbox_id TEXT,
  prompt_id TEXT,
  conversation_id TEXT,
  misses INTEGER NOT NULL DEFAULT 0,
  UNIQUE (org_id, user_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES members(org_id, user_id),
  FOREIGN KEY (org_id, channel_id) REFERENCES channels(org_id, id),
  CHECK ((agent_id IS NULL) = (link_id IS NOT NULL)),
  CHECK ((channel_id IS NULL) = (link_id IS NULL)),
  CHECK (active = 1 OR status <> 'pending'),
  CHECK (started_at IS NOT NULL OR (sandbox_id IS NULL AND prompt_id IS NULL)),
  CHECK ((prompt_id IS NULL) = (conversation_id IS NULL))
);

CREATE UNIQUE INDEX agent_turns_active ON agent_turns(user_id) WHERE active = 1;
CREATE INDEX agent_turns_day ON agent_turns(user_id, created_at);
CREATE INDEX agent_turns_thread ON agent_turns(user_id, agent_id, channel_id, seq);

ALTER TABLE messages ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1));
