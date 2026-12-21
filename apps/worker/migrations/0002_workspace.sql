ALTER TABLE "user" ADD COLUMN locale TEXT;
ALTER TABLE "user" ADD COLUMN localeAuto INTEGER NOT NULL DEFAULT 1;

CREATE TABLE organizations (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL UNIQUE REFERENCES "user"(id),
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('team', 'personal')),
  timezone TEXT NOT NULL,
  owner_timezone TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE channels (
  id TEXT PRIMARY KEY NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  UNIQUE (org_id, name)
);
