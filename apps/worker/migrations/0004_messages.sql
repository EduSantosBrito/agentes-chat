CREATE UNIQUE INDEX channels_org_id ON channels(org_id, id);

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, channel_id) REFERENCES channels(org_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES members(org_id, user_id)
);

CREATE INDEX messages_history ON messages(org_id, channel_id, seq);
