import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { checkServer } from "@agenteschat/client/lib/server";
import { Miniflare } from "miniflare";

const origin = "https://chat.example.com";
const token = randomBytes(32).toString("base64url");
const password = randomBytes(18).toString("base64url");
const login = { email: "nilo@example.com", password };
const owner = { ...login, name: "Nilo", token };
let runtime: Miniflare;
let local: URL;

beforeAll(async () => {
  const bundle = await Bun.build({
    entrypoints: [`${import.meta.dir}/../src/index.ts`],
    target: "browser",
    conditions: ["workerd"],
    external: ["node:*"],
  });
  const entry = bundle.outputs[0];
  if (!bundle.success || !entry) throw new AggregateError(bundle.logs);
  runtime = new Miniflare({
    cf: false,
    workers: [
      {
        config: {
          name: "chat",
          compatibilityDate: "2026-10-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents: await entry.text() } },
          },
          env: {
            DB: { type: "d1", id: "test" },
            PUBLIC_URL: { type: "text", value: origin },
            AGENTES_SECRET: { type: "text", value: randomBytes(48).toString("hex") },
            OWNER_CLAIM_SHA256: { type: "text", value: createHash("sha256").update(token).digest("hex") },
          },
        },
      },
    ],
  });
  local = await runtime.ready;
  const db = await runtime.getD1Database("DB");
  const dir = `${import.meta.dir}/../migrations`;
  const files = Array.from(new Bun.Glob("*.sql").scanSync(dir)).sort();
  for (const file of files) {
    const sql = await Bun.file(`${dir}/${file}`).text();
    await db.exec(sql.replaceAll("\n", " ").replaceAll(";", ";\n"));
  }
});

afterAll(async () => {
  await runtime?.dispose();
});

function post(path: string, body: object, headers: Record<string, string> = {}) {
  return fetch(new URL(path, local), {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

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
  expect((await post(claim, { ...owner, token: randomBytes(32).toString("hex") })).status).toBe(401);

  const attempts = await Promise.all([post(claim, owner), post(claim, owner)]);
  expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
  expect((await post(claim, { ...owner, email: "second@example.com" })).status).toBe(409);
  expect(await (await fetch(new URL("/api/app/auth-config", local))).json()).toMatchObject({
    ownerClaim: false,
    signupOpen: false,
  });
  const cookie = attempts
    .find((r) => r.ok)
    ?.headers.get("set-cookie")
    ?.split(";")[0];
  if (!cookie) throw new Error("Missing session cookie");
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
    organizations: [{ name: "Example", role: "owner", onboarding: { generalChannelId: expect.any(String) } }],
  });
  expect((await fetch(new URL("/api/app/organizations/other/settings", local), { headers: { cookie } })).status).toBe(
    404,
  );
  expect((await post("/api/app/device-accounts/sign-out", {}, { cookie })).ok).toBe(true);
  expect((await me()).status).toBe(401);

  const refusedLogin = await post("/api/auth/sign-in/email", { ...login, password: "A different password" });
  expect(refusedLogin.status).toBe(401);
  const signedIn = await post("/api/auth/sign-in/email", login);
  const next = signedIn.headers.get("set-cookie")?.split(";")[0];
  if (!next) throw new Error("Missing sign-in cookie");
  const accounts = await fetch(new URL("/api/app/device-accounts", local), { headers: { cookie: next } });
  expect(await accounts.json()).toMatchObject({
    accounts: [{ current: true, user: { email: login.email }, organizations: [{ name: "Example" }] }],
  });
});
