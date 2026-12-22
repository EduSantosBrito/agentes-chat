import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { get, local, login, origin, owner, password, post, runtime, session, setup } from "./runtime";

const chosen = "ana@example.com";
const guest = "lia@example.com";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/** A database left by a release that accepted any address with the claim token. */
async function previousRelease(inviteToken: string) {
  const hash = await hashPassword(password);
  const db = await runtime.getD1Database("DB");
  const now = new Date().toISOString();
  const person = (id: string, email: string) => [
    db
      .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
      .bind(id, id, email, now, now),
    db
      .prepare(`INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt)
        VALUES (?, ?, 'credential', ?, ?, ?, ?)`)
      .bind(id, id, id, hash, now, now),
  ];
  await db.batch([
    ...person("former", login.email),
    ...person("guest", guest),
    db
      .prepare(`INSERT INTO organizations (id, owner_id, name, mode, timezone, created_at)
      VALUES ('old', 'former', 'Team', 'team', 'UTC', ?)`)
      .bind(now),
    db.prepare("INSERT INTO channels (id, org_id, name) VALUES ('first', 'old', 'general')"),
    db.prepare("INSERT INTO members (org_id, user_id, joined_at) VALUES ('old', 'former', ?)").bind(now),
    db.prepare("INSERT INTO members (org_id, user_id, joined_at) VALUES ('old', 'guest', ?)").bind(now),
    db
      .prepare("INSERT INTO invitations (org_id, email, digest, expires_at) VALUES ('old', ?, ?, unixepoch() + 3600)")
      .bind(chosen, digest(inviteToken)),
  ]);
  return async () => {
    const { results } = await db
      .prepare(`SELECT u.id, u.email, o.owner_id AS ownerId FROM "user" u
        JOIN members m ON m.user_id = u.id JOIN organizations o ON o.id = m.org_id ORDER BY u.id`)
      .all();
    return results;
  };
}

describe("the chosen address has no account", () => {
  setup(undefined, undefined, chosen);

  test("an owner recorded under another email loses entry without a transfer, a deletion or a new way in", async () => {
    const inviteToken = randomBytes(32).toString("base64url");
    const records = await previousRelease(inviteToken);
    const before = await records();
    expect(before).toHaveLength(2);

    const former = session(await post("/api/auth/sign-in/email", login));
    expect(await (await get("/api/app/me", former)).json()).toMatchObject({ organizations: [] });
    for (const path of ["members", "channels", "channels/first/messages"]) {
      expect((await get(`/api/app/organizations/old/${path}`, former)).status).toBe(404);
    }
    const live = await fetch(new URL("/api/app/organizations/old/live", local), {
      headers: { cookie: former, origin },
    });
    expect(live.status).toBe(404);
    const invited = await post(
      "/api/app/organizations/old/invitations",
      { email: "rui@example.com" },
      { cookie: former },
    );
    expect(invited.status).toBe(404);
    expect((await post("/api/app/organizations", { name: "Another" }, { cookie: former })).status).toBe(403);

    const arriving = { name: "Ana", email: chosen, password };
    expect((await post("/api/auth/invite-claim", { ...arriving, token: inviteToken })).status).toBe(401);
    expect((await post("/api/auth/owner-claim", { ...arriving, token: owner.token })).status).toBe(409);
    expect(await (await fetch(new URL("/api/instance", local))).json()).toMatchObject({ ownerClaim: false });

    const member = session(await post("/api/auth/sign-in/email", { email: guest, password }));
    expect(await (await get("/api/app/me", member)).json()).toMatchObject({
      organizations: [{ id: "old", role: "member" }],
    });
    expect((await post("/api/app/organizations", { name: "Another" }, { cookie: member })).status).toBe(403);
    expect(await records()).toEqual(before);
  });
});

describe("the chosen address belongs to a member", () => {
  setup(undefined, undefined, guest);

  test("the member keeps their role and creates no workspace", async () => {
    const records = await previousRelease(randomBytes(32).toString("base64url"));
    const before = await records();
    const member = session(await post("/api/auth/sign-in/email", { email: guest, password }));

    const created = await post("/api/app/organizations", { name: "Another" }, { cookie: member });
    expect(created.status).toBe(403);
    const invited = await post(
      "/api/app/organizations/old/invitations",
      { email: "rui@example.com" },
      { cookie: member },
    );
    expect(invited.status).toBe(403);
    const claimed = await post("/api/auth/owner-claim", { name: "Lia", email: guest, password, token: owner.token });
    expect(claimed.status).toBe(409);
    expect(await (await get("/api/app/me", member)).json()).toMatchObject({
      organizations: [{ id: "old", role: "member" }],
    });
    expect(await records()).toEqual(before);
  });
});
