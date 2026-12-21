import { nameIsPassword } from "@agenteschat/client/lib/text";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { constantTimeEqual } from "better-auth/crypto";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import { join, pendingInvite, tokenDigest } from "./invitations";

const claim = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/),
  name: z.string().trim().min(1).max(100),
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(8).max(128),
});

function registration<Path extends "/owner-claim" | "/invite-claim">(
  path: Path,
  { DB, OWNER_CLAIM_SHA256 }: WorkerEnv,
) {
  return createAuthEndpoint(path, { method: "POST", body: claim, use: [formCsrfMiddleware] }, async (ctx) => {
    const { token, email, password, name } = ctx.body;
    const digest = tokenDigest(token);
    const invited = path === "/invite-claim";
    if (invited) {
      if (!(await pendingInvite(DB, digest, email))) throw new APIError("UNAUTHORIZED");
    } else if (!constantTimeEqual(digest, OWNER_CLAIM_SHA256)) throw new APIError("UNAUTHORIZED");
    if (nameIsPassword(name, password)) throw new APIError("BAD_REQUEST", { code: "NAME_IS_PASSWORD" });

    const hash = await ctx.context.password.hash(password);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const [created] = await DB.batch([
      ...(invited
        ? join(DB, digest, email, id, name, now)
        : [
            DB.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
          SELECT ?, ?, ?, 0, ?, ? WHERE NOT EXISTS (SELECT 1 FROM "user")`).bind(id, name, email, now, now),
          ]),
      DB.prepare(`INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt)
          SELECT ?, id, 'credential', id, ?, ?, ? FROM "user" WHERE id = ?`).bind(
        crypto.randomUUID(),
        hash,
        now,
        now,
        id,
      ),
    ]);
    if (!created?.meta.changes) throw new APIError("CONFLICT");
    const adapter = ctx.context.internalAdapter;
    const user = await adapter.findUserById(id);
    const session = user && (await adapter.createSession(id));
    if (!user || !session) throw new APIError("INTERNAL_SERVER_ERROR");
    await setSessionCookie(ctx, { user, session });
    ctx.setStatus(201);
    return ctx.json({ user: { id, name, email } });
  });
}

export function authentication(env: WorkerEnv) {
  return betterAuth({
    baseURL: env.PUBLIC_URL,
    secret: env.AGENTES_SECRET,
    database: env.DB,
    user: {
      additionalFields: {
        locale: { type: "string", required: false, input: false },
        localeAuto: { type: "boolean", required: false, input: false },
      },
    },
    emailAndPassword: { enabled: true, disableSignUp: true },
    advanced: { database: { validateSchema: false }, ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: { "/owner-claim": { window: 60, max: 10 }, "/invite-claim": { window: 60, max: 10 } },
    },
    plugins: [
      {
        id: "private-sign-in",
        endpoints: { ownerClaim: registration("/owner-claim", env), inviteClaim: registration("/invite-claim", env) },
      },
    ],
  });
}
