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
import { registerAgentChat, sweepAgentChat } from "./agent-chat";
import { dueRoutines, registerAssistants, registerRunner } from "./assistants";
import { authentication } from "./auth";
import type { Bindings } from "./bindings";
import { registerBoat, sweepBoat } from "./boat";
import { channelInput, channels, createChannel, cursor, hasChannel, history, messageInput, send } from "./chat";
import { registerDocuments } from "./documents";
import { emailAddress } from "./email";
import { registerFiles, sweepFiles } from "./files";
import { invite } from "./invitations";
import { connectLive, notifyTeam } from "./live";
import { createWorkspace, members, settings, summary, workspaceInput, workspaceOf } from "./workspace";

export { TeamLive } from "./live";

const app = new Hono<Bindings>();
const localeInput = z.object({ locale: z.enum(LOCALE_CODES), auto: z.boolean().default(false) });
const socialProviders = { google: false, github: false, apple: false };
const version = "0.1.0-edge";
const emailLookup = z.object({ email: emailAddress });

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
  const org = await workspaceOf(env, user.id);
  return { user, organizations: org ? [summary(org, env)] : [] };
}

function failure(path: string, code: string, message: string) {
  const error = { code, message };
  return path.startsWith("/api/auth/") ? error : { error };
}

const limit = bodyLimit({
  // A 4,000-character field can occupy 24,000 bytes after JSON escaping.
  maxSize: 32 * 1024,
  onError: (c) => c.json(failure(c.req.path, "body.too_large", "Request body too large"), 413),
});
app.use("/api/*", (c, next) => {
  const upload =
    c.req.method === "POST" && /^\/api\/app\/organizations\/[^/]+\/channels\/[^/]+\/files$/.test(c.req.path);
  return upload ? next() : limit(c, next);
});
app.use("/api/*", async (c, next) => {
  const runner = c.req.path === "/api/runner/claim" || c.req.path === "/api/runner/complete";
  const allowed = runner
    ? !c.req.raw.headers.has("origin") && !c.req.raw.headers.has("cookie")
    : c.req.header("origin") === c.env.PUBLIC_URL;
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !allowed) {
    return c.json(failure(c.req.path, "origin.refused", "Cross-origin request refused"), 403);
  }
  await next();
  if (c.res.status !== 101) c.header("Cache-Control", "no-store");
});

registerRunner(app);

app.get("/api/health", (c) => c.json({ status: "ok", version, edition: "selfhost" } satisfies Health));

app.get("/api/instance", async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  return c.json({
    name: "agentes.chat",
    version,
    api: APP_API,
    minApi: APP_API,
    url: c.env.PUBLIC_URL,
    sourceUrl: c.env.SOURCE_URL,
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
  (c) => authentication(c.env, c.executionCtx).handler(c.req.raw),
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
  if (user.email !== c.env.OWNER_EMAIL || (await workspaceOf(c.env, user.id))?.role === "member")
    return c.json(failure(c.req.path, "org.forbidden", "Only the owner can create a workspace"), 403);
  const { saved, created } = await createWorkspace(c.env, user.id, input.data);
  const organization = summary(saved, c.env);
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
  const org = await workspaceOf(c.env, c.get("user").id);
  if (!org || org.id !== c.req.param("id")) return c.notFound();
  c.set("workspace", org);
  await next();
});

registerDocuments(app);
registerBoat(app);
registerFiles(app);
registerAssistants(app);
registerAgentChat(app);

app.get("/api/app/organizations/:id/live", async (c) => {
  if (c.req.header("origin") !== c.env.PUBLIC_URL)
    return c.json(failure(c.req.path, "origin.refused", "Cross-origin request refused"), 403);
  return connectLive(c.env, c.get("workspace").id, c.req.raw);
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

app.get("/api/app/organizations/:id/channels", async (c) =>
  c.json({ channels: await channels(c.env.DB, c.get("workspace").id) }),
);

app.post("/api/app/organizations/:id/channels", async (c) => {
  const orgId = c.get("workspace").id;
  const input = channelInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "channel.invalid", "Invalid channel name"), 400);
  const channel = await createChannel(c.env.DB, orgId, input.data.name);
  if (!channel) return c.json(failure(c.req.path, "channel.exists", "Channel already exists"), 409);
  c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
  return c.json({ channel }, 201);
});

const messagesPath = "/api/app/organizations/:id/channels/:channelId/messages";

app.use(messagesPath, async (c, next) => {
  if (!(await hasChannel(c.env.DB, c.get("workspace").id, c.req.param("channelId")))) return c.notFound();
  await next();
});

app.get(messagesPath, async (c) => {
  const before = cursor.safeParse(c.req.query("before"));
  if (!before.success) return c.json(failure(c.req.path, "cursor.invalid", "Invalid message cursor"), 400);
  return c.json(await history(c.env.DB, c.get("workspace").id, c.req.param("channelId"), before.data));
});

app.post(messagesPath, async (c) => {
  const input = messageInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json(failure(c.req.path, "message.invalid", "Invalid message"), 400);
  const orgId = c.get("workspace").id;
  const saved = await send(c.env.DB, orgId, c.req.param("channelId"), c.get("user").id, input.data);
  if (!saved) return c.json(failure(c.req.path, "message.conflict", "Message ID already used"), 409);
  if (saved.created) c.executionCtx.waitUntil(notifyTeam(c.env, orgId, "messages"));
  return c.json({ message: saved.message }, saved.created ? 201 : 200);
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

async function cleanup(env: WorkerEnv, now: number) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitations WHERE expires_at <= unixepoch()"),
    env.DB.prepare("DELETE FROM rateLimit WHERE lastRequest < ?").bind(now - 86_400_000),
    env.DB.prepare("UPDATE runs SET handoff=NULL,expires=NULL,status='pending' WHERE expires<=?").bind(now),
    env.DB.prepare("DELETE FROM session WHERE expiresAt < ?").bind(new Date(now).toISOString()),
  ]);
}

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: WorkerEnv) {
    const results = await Promise.allSettled([
      cleanup(env, event.scheduledTime),
      dueRoutines(env, event.scheduledTime),
      sweepFiles(env),
      sweepBoat(env),
      sweepAgentChat(env),
    ]);
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length) throw new AggregateError(failures, "Scheduled workspace maintenance failed");
  },
};
