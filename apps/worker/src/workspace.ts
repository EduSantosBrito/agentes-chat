import type { Member, OrgSettings, OrgSummary } from "@agenteschat/client";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import { chatConnection } from "./codex-config";

const timezone = z
  .string()
  .max(64)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });

export const workspaceInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  mode: z.enum(["team", "personal"]).default("team"),
  timezone: timezone.default("UTC"),
  memberTimezone: timezone.optional(),
});

const workspace = z.object({
  id: z.string(),
  name: z.string(),
  mode: workspaceInput.shape.mode,
  timezone: z.string(),
  role: z.enum(["owner", "member"]),
  createdAt: z.string(),
  generalChannelId: z.string(),
});

export type Workspace = z.infer<typeof workspace>;

/**
 * The workspace this person may enter. A recorded owner whose email is not OWNER_EMAIL was neither
 * chosen nor invited, so they enter none. Their data and the other members stay as they are.
 */
export async function workspaceOf(env: WorkerEnv, userId: string) {
  const row = await env.DB.prepare(`SELECT o.id, o.name, o.mode, o.timezone, o.created_at AS createdAt,
    CASE WHEN m.user_id = o.owner_id THEN 'owner' ELSE 'member' END AS role, c.id AS generalChannelId
    FROM members m JOIN organizations o ON m.org_id = o.id JOIN channels c ON c.org_id = o.id
    JOIN "user" u ON u.id = m.user_id
    WHERE m.user_id = ? AND c.name = 'general' AND (m.user_id <> o.owner_id OR u.email = ?)`)
    .bind(userId, env.OWNER_EMAIL)
    .first();
  return row ? workspace.parse(row) : null;
}

export async function members(db: WorkerEnv["DB"], orgId: string): Promise<Member[]> {
  const { results } = await db
    .prepare(`SELECT u.id AS userId, u.name, u.email, u.image, m.joined_at AS joinedAt,
      CASE WHEN u.id = o.owner_id THEN 'owner' ELSE 'member' END AS role,
      CASE WHEN u.id = o.owner_id THEN 'owner' ELSE u.id END AS handle,
      CASE WHEN u.id = o.owner_id THEN COALESCE(o.owner_timezone, o.timezone) ELSE o.timezone END AS timezone
    FROM members m JOIN "user" u ON u.id = m.user_id JOIN organizations o ON o.id = m.org_id
    WHERE m.org_id = ? ORDER BY m.joined_at, m.user_id`)
    .bind(orgId)
    .all<Member>();
  return results;
}

export async function createWorkspace(env: WorkerEnv, owner: string, input: z.infer<typeof workspaceInput>) {
  const db = env.DB;
  const id = crypto.randomUUID();
  const [created] = await db.batch([
    db
      .prepare(`INSERT INTO organizations (id, owner_id, name, mode, timezone, owner_timezone, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner_id) DO NOTHING`)
      .bind(id, owner, input.name, input.mode, input.timezone, input.memberTimezone ?? null, new Date().toISOString()),
    db
      .prepare(`INSERT INTO channels (id, org_id, name)
      SELECT ?, id, 'general' FROM organizations WHERE id = ?`)
      .bind(crypto.randomUUID(), id),
    db
      .prepare(
        `INSERT INTO members (org_id, user_id, joined_at) SELECT id, owner_id, created_at FROM organizations WHERE id = ?`,
      )
      .bind(id),
  ]);
  const saved = await workspaceOf(env, owner);
  if (!saved) throw new Error("Missing workspace after creation");
  return { saved, created: Boolean(created?.meta.changes) };
}

export function summary({ id, name, mode, createdAt, generalChannelId, role }: Workspace, env: WorkerEnv): OrgSummary {
  return {
    id,
    name,
    mode,
    createdAt,
    role,
    teamChat: {
      generalChannelId,
      sourceUrl: env.SOURCE_URL,
      boat:
        env.BOAT_ENABLED === "true" && (role === "owner" || env.BOAT_NETWORK === "deny") ? env.BOAT_NETWORK : undefined,
      agentChat: chatConnection(env) ? true : undefined,
    },
  };
}

export function settings({ name, mode, timezone }: Workspace): OrgSettings {
  return {
    name,
    mode,
    timezone,
    context: "",
    defaultCredentialId: null,
    routerModel: null,
    summaryModel: null,
    actionCheck: true,
    autoModels: {},
    gifs: false,
    gifRating: "g",
    agentStickers: false,
    agentMedia: "never",
    voiceMessages: false,
    voiceAvailable: false,
    gifsAvailable: false,
    agentMediaAvailable: false,
  };
}
