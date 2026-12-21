import { expect, test } from "bun:test";
import { get, migrate, owner, post, runtime, session, setup } from "./runtime";

setup(2);

test("the original workspace and general channel still open for their owner after the upgrade", async () => {
  const cookie = session(await post("/api/auth/owner-claim", owner));
  const db = await runtime.getD1Database("DB");
  await db.batch([
    db.prepare(`INSERT INTO organizations (id, owner_id, name, mode, timezone, created_at)
      SELECT 'original', id, 'Team', 'team', 'UTC', createdAt FROM "user"`),
    db.prepare("INSERT INTO channels (id, org_id, name) VALUES ('first', 'original', 'general')"),
  ]);
  await migrate(3);
  expect(await (await get("/api/app/me", cookie)).json()).toMatchObject({
    organizations: [{ id: "original", role: "owner", teamChat: { generalChannelId: "first" } }],
  });
  const result = await get("/api/app/organizations/original/members", cookie);
  expect(await result.json()).toMatchObject({ members: [{ email: owner.email, role: "owner" }] });
});
