import type {
  AuthConfig,
  ConnectorCatalog,
  DeviceAccount,
  Health,
  Instance,
  Me,
  OrgRoles,
  SignInOptions,
  User,
} from "@agenteschat/client";
import { APP_API } from "@agenteschat/client/lib/server";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import { authentication } from "./auth";
import { invite } from "./invitations";
import { createWorkspace, members, settings, summary, type Workspace, workspaceInput, workspaceOf } from "./workspace";

const app = new Hono<{ Bindings: WorkerEnv; Variables: { user: User; workspace: Workspace } }>();
const localeInput = z.object({ locale: z.enum(LOCALE_CODES), auto: z.boolean().default(false) });
const socialProviders = { google: false, github: false, apple: false };
const version = "0.1.0-edge";
const emailLookup = z.object({ email: z.email().max(254).toLowerCase() });

async function waitingForOwner(env: WorkerEnv) {
  return (await env.DB.prepare('SELECT 1 FROM "user" LIMIT 1').first()) === null;
}

async function currentUser(env: WorkerEnv, headers: Headers) {
  const identity = await authentication(env).api.getSession({ headers });
  if (!identity) return null;
  const { id, name, email, image, emailVerified, locale, localeAuto } = identity.user;
  return {
    id,
    name,
    email,
    image: image ?? null,
    emailVerified,
    hasPassword: true,
    locale,
    localeAuto: localeAuto ?? true,
  };
}

async function me(env: WorkerEnv, user: User): Promise<Me> {
  const org = await workspaceOf(env.DB, user.id);
  return { user, organizations: org ? [summary(org)] : [] };
}

function failure(path: string, code: string, message: string) {
  const error = { code, message };
  return path.startsWith("/api/auth/") ? error : { error };
}

app.use(
  "/api/*",
  bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) => c.json(failure(c.req.path, "body.too_large", "Request body too large"), 413),
  }),
);
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("origin") !== c.env.PUBLIC_URL) {
    return c.json(failure(c.req.path, "origin.refused", "Cross-origin request refused"), 403);
  }
  await next();
  c.header("Cache-Control", "no-store");
});

app.get("/api/health", (c) => c.json({ status: "ok", version, edition: "selfhost" } satisfies Health));

app.get("/api/instance", async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  return c.json({
    name: "agentes.chat",
    version,
    api: APP_API,
    minApi: APP_API,
    url: c.env.PUBLIC_URL,
    signIn: { email: true, ...socialProviders },
    signup: "invite",
    ownerClaim: await waitingForOwner(c.env),
    cloud: false,
  } satisfies Instance);
});

app.get("/api/app/auth-config", async (c) =>
  c.json({
    publicUrl: c.env.PUBLIC_URL,
    socialProviders,
    firstRun: false,
    signupOpen: false,
    ownerClaim: await waitingForOwner(c.env),
    passwordReset: false,
    cloud: false,
  } satisfies AuthConfig),
);

app.post("/api/app/sign-in-options", async (c) => {
  const input = emailLookup.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "email.invalid", "Invalid email"), 400);
  const account = !(await waitingForOwner(c.env));
  return c.json({ account, password: account, providers: [], canSignUp: false } satisfies SignInOptions);
});

app.on(
  "POST",
  ["/api/auth/owner-claim", "/api/auth/invite-claim", "/api/auth/sign-out", "/api/auth/sign-in/email"],
  (c) => authentication(c.env).handler(c.req.raw),
);

app.get("/api/app/device-accounts", async (c) => {
  const user = await currentUser(c.env, c.req.raw.headers);
  const accounts: DeviceAccount[] = user ? [{ current: true, ...(await me(c.env, user)), unread: [] }] : [];
  return c.json({ accounts });
});

app.post("/api/app/device-accounts/sign-out", async (c) => {
  const result = await authentication(c.env).api.signOut({ headers: c.req.raw.headers, asResponse: true });
  if (!result.ok) return result;
  for (const cookie of result.headers.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
  return c.json({ signedIn: false });
});

app.use("/api/app/*", async (c, next) => {
  const user = await currentUser(c.env, c.req.raw.headers);
  if (!user) return c.json(failure(c.req.path, "unauthorized", "Sign in to continue"), 401);
  c.set("user", user);
  await next();
});

app.get("/api/app/me", async (c) => c.json(await me(c.env, c.get("user"))));

app.patch("/api/app/me", async (c) => {
  const input = localeInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "locale.invalid", "Invalid locale"), 400);
  await c.env.DB.prepare('UPDATE "user" SET locale = ?, localeAuto = ?, updatedAt = ? WHERE id = ?')
    .bind(input.data.locale, Number(input.data.auto), new Date().toISOString(), c.get("user").id)
    .run();
  return c.body(null, 204);
});

app.post("/api/app/organizations", async (c) => {
  const input = workspaceInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "org.invalid", "Invalid workspace"), 400);
  const user = c.get("user");
  const existing = await workspaceOf(c.env.DB, user.id);
  if (existing?.role === "member")
    return c.json(failure(c.req.path, "org.forbidden", "Only the owner can create a workspace"), 403);
  const { saved, created } = await createWorkspace(c.env.DB, user.id, input.data);
  const organization = summary(saved);
  return c.json(
    {
      organization,
      generalChannelId: saved.generalChannelId,
      me: { user, organizations: [organization] },
    },
    created ? 201 : 200,
  );
});

app.get("/api/app/connectors/catalog", (c) => c.json({ connectors: [], builtinScopes: [] } satisfies ConnectorCatalog));

app.use("/api/app/organizations/:id/*", async (c, next) => {
  const org = await workspaceOf(c.env.DB, c.get("user").id);
  if (!org || org.id !== c.req.param("id")) return c.notFound();
  c.set("workspace", org);
  await next();
});

app.post("/api/app/organizations/:id/invitations", async (c) => {
  const org = c.get("workspace");
  if (org.role !== "owner")
    return c.json(failure(c.req.path, "invite.forbidden", "Only the owner can invite people"), 403);
  const input = emailLookup.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "email.invalid", "Invalid email"), 400);
  const invitation = await invite(c.env, org.id, input.data.email);
  if (!invitation) return c.json(failure(c.req.path, "invite.unavailable", "Already a member or no free seats"), 409);
  return c.json(invitation, 201);
});

app.get("/api/app/organizations/:id/:part", async (c) => {
  const org = c.get("workspace");
  switch (c.req.param("part")) {
    case "settings":
      return c.json(settings(org));
    case "members":
      return c.json({ members: await members(c.env.DB, org.id) });
    case "roles":
      return c.json({ roles: [], areas: [], colors: [], icons: [] } satisfies OrgRoles);
    case "former-agents":
    case "agents":
      return c.json({ agents: [] });
    case "first-delivery":
      return c.json({ delivery: null });
    case "first-agents":
      return c.json({ proposal: null });
    default:
      return c.notFound();
  }
});

app.notFound((c) => c.json(failure(c.req.path, "not_found", "Not found"), 404));

export default app;
