CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  editor_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id, editor_id) REFERENCES members(org_id, user_id)
);

CREATE INDEX documents_recent ON documents(org_id, updated_at DESC);
CREATE INDEX session_expiry ON session(expiresAt);
CREATE INDEX rate_expiry ON rateLimit(lastRequest);
CREATE INDEX run_expiry ON runs(expires) WHERE expires IS NOT NULL;
