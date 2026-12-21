import type { OrgSettings, OrgSummary } from "@agenteschat/client";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";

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
  memberTimezone: z.string(),
  createdAt: z.string(),
  generalChannelId: z.string(),
});

type Workspace = z.infer<typeof workspace>;

export async function workspaceOf(db: WorkerEnv["DB"], userId: string) {
  const row = await db
    .prepare(`SELECT o.id, o.name, o.mode, o.timezone, o.created_at AS createdAt,
    COALESCE(o.owner_timezone, o.timezone) AS memberTimezone, c.id AS generalChannelId
    FROM organizations o JOIN channels c ON c.org_id = o.id
    WHERE o.owner_id = ? AND c.name = 'general'`)
    .bind(userId)
    .first();
  return row ? workspace.parse(row) : null;
}

export async function createWorkspace(db: WorkerEnv["DB"], owner: string, input: z.infer<typeof workspaceInput>) {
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
  ]);
  const saved = await workspaceOf(db, owner);
  if (!saved) throw new Error("Missing workspace after creation");
  return { saved, created: Boolean(created?.meta.changes) };
}

export function summary({ id, name, mode, createdAt, generalChannelId }: Workspace): OrgSummary {
  return { id, name, mode, createdAt, role: "owner", onboarding: { step: "workspace", generalChannelId } };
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
