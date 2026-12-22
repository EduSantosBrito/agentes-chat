import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { checkServer } from "@agenteschat/client/lib/server";
import { local, login, origin, owner, post, session, setup } from "./runtime";

setup();

test("health probes do not require a browser origin", async () => {
  expect((await fetch(new URL("/api/health", local), { method: "HEAD" })).status).toBe(200);
});

test("desktop discovery, private first account, and the web session share one identity", async () => {
  const discovery = await checkServer(origin, async (url) => {
    const response = await fetch(new URL(new URL(url).pathname, local), { headers: { origin: "tauri://localhost" } });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    return response;
  });
  expect(discovery).toMatchObject({ ok: true, instance: { ownerClaim: true, signup: "invite" } });
  const claim = "/api/auth/owner-claim";
  expect((await post("/api/auth/sign-up/email", owner)).status).toBe(404);
  const refusal = async (input: typeof owner) => {
    const response = await post(claim, input);
    return { status: response.status, body: await response.json() };
  };
  const wrongToken = await refusal({ ...owner, token: randomBytes(32).toString("hex") });
  expect(wrongToken).toEqual({ status: 401, body: { code: "OWNER_CLAIM_INVALID", message: expect.any(String) } });
  expect(JSON.stringify(wrongToken)).not.toContain(owner.email);
  expect(await refusal({ ...owner, email: "second@example.com" })).toEqual(wrongToken);
  expect((await post("/api/auth/invite-claim", owner)).status).toBe(401);
  expect(await (await fetch(new URL("/api/instance", local))).json()).toMatchObject({ ownerClaim: true });

  const attempts = await Promise.all([post(claim, { ...owner, email: owner.email.toUpperCase() }), post(claim, owner)]);
  expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
  expect((await post(claim, owner)).status).toBe(409);
  expect((await post(claim, { ...owner, email: "second@example.com" })).status).toBe(401);
  expect(await (await fetch(new URL("/api/app/auth-config", local))).json()).toMatchObject({
    ownerClaim: false,
    signupOpen: false,
  });
  const success = attempts.find((r) => r.ok);
  if (!success) throw new Error("No successful owner claim");
  const cookie = session(success);
  const me = () => fetch(new URL("/api/app/me", local), { headers: { cookie } });
  const refused = await post(
    "/api/app/organizations",
    { name: "Unwanted" },
    {
      cookie,
      origin: "https://elsewhere.example.com",
    },
  );
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: "origin.refused" } });
  expect(await (await me()).json()).toMatchObject({ user: { email: login.email }, organizations: [] });
  const locale = await fetch(new URL("/api/app/me", local), {
    method: "PATCH",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({ locale: "pt-BR" }),
  });
  expect(locale.status).toBe(204);
  const create = (name: string) => post("/api/app/organizations", { name, timezone: "America/Sao_Paulo" }, { cookie });
  expect((await create("Example")).status).toBe(201);
  const repeat = await create("Another");
  expect(repeat.status).toBe(200);
  expect(await repeat.json()).toMatchObject({ organization: { name: "Example" } });
  expect(await (await me()).json()).toMatchObject({
    user: { locale: "pt-BR", localeAuto: false },
    organizations: [{ name: "Example", role: "owner", teamChat: { generalChannelId: expect.any(String) } }],
  });
  expect((await fetch(new URL("/api/app/organizations/other/settings", local), { headers: { cookie } })).status).toBe(
    404,
  );
  expect((await post("/api/app/device-accounts/sign-out", {}, { cookie })).ok).toBe(true);
  expect((await me()).status).toBe(401);

  const refusedLogin = await post("/api/auth/sign-in/email", { ...login, password: "A different password" });
  expect(refusedLogin.status).toBe(401);
  const signedIn = await post("/api/auth/sign-in/email", login);
  const next = session(signedIn);
  const accounts = await fetch(new URL("/api/app/device-accounts", local), { headers: { cookie: next } });
  expect(await accounts.json()).toMatchObject({
    accounts: [{ current: true, user: { email: login.email }, organizations: [{ name: "Example" }] }],
  });
});
