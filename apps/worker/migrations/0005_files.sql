CREATE TABLE files (
  id TEXT PRIMARY KEY NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  digest BLOB NOT NULL,
  expires_at INTEGER DEFAULT (unixepoch() + 3600)
);

CREATE INDEX files_usage ON files(org_id, size);
CREATE INDEX files_pending ON files(expires_at) WHERE expires_at IS NOT NULL;

ALTER TABLE messages ADD COLUMN file_id TEXT REFERENCES files(id);
CREATE UNIQUE INDEX messages_file ON messages(file_id) WHERE file_id IS NOT NULL;
CREATE INDEX messages_drive ON messages(org_id, seq) WHERE file_id IS NOT NULL;
