import { createHash, randomBytes } from "node:crypto";
import type { WorkerEnv } from "../alchemy.run";

const seats = 3;

export function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function invite(env: WorkerEnv, orgId: string, email: string) {
  const token = randomBytes(32).toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  const [, issued] = await env.DB.batch([
    env.DB.prepare("DELETE FROM invitations WHERE org_id = ? AND (expires_at <= unixepoch() OR email = ?)").bind(
      orgId,
      email,
    ),
    env.DB.prepare(`INSERT INTO invitations (org_id, email, digest, expires_at)
      SELECT ?1, ?2, ?3, ?4
      WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE email = ?2)
      AND (SELECT count(*) FROM members WHERE org_id = ?1)
        + (SELECT count(*) FROM invitations WHERE org_id = ?1) < ?5`).bind(
      orgId,
      email,
      tokenDigest(token),
      expires,
      seats,
    ),
  ]);
  if (!issued?.meta.changes) return null;
  return { url: `${env.PUBLIC_URL}/owner#invite=${token}`, expiresAt: new Date(expires * 1000).toISOString() };
}

export async function pendingInvite(db: WorkerEnv["DB"], digest: string, email: string) {
  return db
    .prepare("SELECT org_id FROM invitations WHERE digest = ? AND email = ? AND expires_at > unixepoch()")
    .bind(digest, email)
    .first<string>("org_id");
}

export function join(db: WorkerEnv["DB"], digest: string, email: string, id: string, name: string, now: string) {
  return [
    db
      .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
      SELECT ?, ?, email, 0, ?, ? FROM invitations WHERE digest = ? AND email = ? AND expires_at > unixepoch()`)
      .bind(id, name, now, now, digest, email),
    db
      .prepare(`INSERT INTO members (org_id, user_id, joined_at)
      SELECT i.org_id, u.id, u.createdAt FROM invitations i JOIN "user" u ON u.email = i.email
      WHERE i.digest = ? AND u.id = ?`)
      .bind(digest, id),
    db.prepare("DELETE FROM invitations WHERE digest = ?").bind(digest),
  ];
}
