import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";

type Database = WorkerEnv["DB"];
type Channel = { id: string; name: string };
type Message = {
  id: string;
  seq: number;
  channelId: string;
  userId: string;
  text: string;
  createdAt: string;
};

const pageSize = 50;
const columns = "id, seq, channel_id AS channelId, user_id AS userId, text, created_at AS createdAt";

export const channelInput = z.strictObject({
  name: z
    .string()
    .trim()
    .normalize()
    .toLowerCase()
    .min(1)
    .max(60)
    .regex(/^[\p{L}\p{N}_-]+$/u),
});

export const messageInput = z.strictObject({
  id: z.uuid(),
  text: z.string().trim().min(1).max(4000),
});

export const cursor = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive())
  .optional();

export async function channels(db: Database, orgId: string) {
  const { results } = await db
    .prepare(`SELECT id, name FROM channels WHERE org_id = ?
    ORDER BY name = 'general' DESC, name`)
    .bind(orgId)
    .all<Channel>();
  return results;
}

export function createChannel(db: Database, orgId: string, name: string) {
  return db
    .prepare(`INSERT INTO channels (org_id, id, name) VALUES (?, ?, ?)
    ON CONFLICT(org_id, name) DO NOTHING RETURNING id, name`)
    .bind(orgId, crypto.randomUUID(), name)
    .first<Channel>();
}

export async function hasChannel(db: Database, orgId: string, channelId: string) {
  return (
    (await db.prepare("SELECT 1 FROM channels WHERE org_id = ? AND id = ?").bind(orgId, channelId).first()) !== null
  );
}

export async function history(db: Database, orgId: string, channelId: string, before = Number.MAX_SAFE_INTEGER) {
  const { results } = await db
    .prepare(`SELECT ${columns} FROM messages
    WHERE org_id = ? AND channel_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
    .bind(orgId, channelId, before, pageSize + 1)
    .all<Message>();
  return { messages: results.slice(0, pageSize).reverse(), hasMore: results.length > pageSize };
}

export async function send(
  db: Database,
  orgId: string,
  channelId: string,
  userId: string,
  input: z.infer<typeof messageInput>,
) {
  const inserted = await db
    .prepare(`INSERT INTO messages (id, org_id, channel_id, user_id, text, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(org_id, id) DO NOTHING RETURNING ${columns}`)
    .bind(input.id, orgId, channelId, userId, input.text, new Date().toISOString())
    .first<Message>();
  if (inserted) return { message: inserted, created: true };
  const existing = await db
    .prepare(`SELECT ${columns} FROM messages
    WHERE org_id = ? AND id = ? AND channel_id = ? AND user_id = ? AND text = ?`)
    .bind(orgId, input.id, channelId, userId, input.text)
    .first<Message>();
  return existing ? { message: existing, created: false } : null;
}
