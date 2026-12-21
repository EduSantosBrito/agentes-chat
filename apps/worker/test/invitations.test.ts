import { expect, test } from "bun:test";
import { expireInvitations, get, inviteToken, login, makeTeam, password, post, session, setup } from "./runtime";

setup();

test("the owner reserves two seats with expiring, email-bound, single-use links", async () => {
  const { base, cookie, organization } = await makeTeam();
  const issue = (email: string) => post(`${base}/invitations`, { email }, { cookie });
  const first = "lia@example.com";
  const second = "rui@example.com";
  const claim = (token: string, email: string) =>
    post("/api/auth/invite-claim", { token, email, password, name: "Lia" });

  expect((await issue(login.email)).status).toBe(409);
  expect((await post("/api/app/organizations/other/invitations", { email: first }, { cookie })).status).toBe(404);
  expect((await issue("typo@example.com")).status).toBe(201);
  const old = await inviteToken(await issue(first));
  const expired = await inviteToken(await issue(first));
  expect((await claim(old, first)).status).toBe(401);
  await expireInvitations();
  expect((await claim(expired, first)).status).toBe(401);

  const key = await inviteToken(await issue(first.toUpperCase()));
  const reservations = await Promise.all([issue(second), issue("sam@example.com")]);
  expect(reservations.map((r) => r.status).sort()).toEqual([201, 409]);
  const reserved = reservations.find((r) => r.ok);
  if (!reserved) throw new Error("Missing second invitation");
  const third = reserved === reservations[0] ? second : "sam@example.com";
  expect((await claim(key, third)).status).toBe(401);
  const claims = await Promise.all([claim(key, first), claim(key, first)]);
  expect(claims.filter((r) => r.status === 201)).toHaveLength(1);
  expect(claims.some((r) => r.status === 401 || r.status === 409)).toBe(true);
  const accepted = claims.find((r) => r.ok);
  if (!accepted) throw new Error("Invitation not accepted");
  const member = session(accepted);
  expect((await claim(key, first)).status).toBe(401);
  expect((await issue(first)).status).toBe(409);

  expect(await (await get("/api/app/me", member)).json()).toMatchObject({
    user: { email: first },
    organizations: [{ id: organization.id, role: "member", teamChat: { generalChannelId: expect.any(String) } }],
  });
  expect((await post("/api/app/organizations", { name: "Second" }, { cookie: member })).status).toBe(403);
  expect((await post(`${base}/invitations`, { email: "four@example.com" }, { cookie: member })).status).toBe(403);
  const last = session(await claim(await inviteToken(reserved), third));
  expect(await (await get(`${base}/members`, last)).json()).toMatchObject({
    members: [
      { email: login.email, role: "owner" },
      { email: first, role: "member" },
      { email: third, role: "member" },
    ],
  });
  expect((await issue("four@example.com")).status).toBe(409);
  const signedIn = session(await post("/api/auth/sign-in/email", { email: first, password }));
  expect((await get(`${base}/members`, signedIn)).status).toBe(200);
});
