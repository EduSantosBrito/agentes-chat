CREATE TABLE members (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL UNIQUE REFERENCES "user"(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

INSERT INTO members (org_id, user_id, joined_at)
SELECT id, owner_id, created_at FROM organizations;

CREATE TABLE invitations (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, email)
);
