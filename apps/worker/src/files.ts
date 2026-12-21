import type { Hono } from "hono";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import type { Bindings } from "./bindings";
import { cursor, hasChannel, type Message, messageColumns, pageSize } from "./chat";
import { notifyTeam } from "./live";

const maxBytes = 10 * 1024 * 1024;
const teamBytes = 5 * 1024 ** 3;
const teamFiles = 10_000;
const mediaType = "application/octet-stream";
const unavailable = { error: { code: "file.unavailable", message: "File storage unavailable" } };
const upload = z.strictObject({
  id: z.uuid(),
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}\p{Bidi_Control}\\/:]+$/u)
    .refine((value) => !/^[.\s]+$/u.test(value)),
});

type FileRef = { orgId: string; id: string };
type DriveFile = { id: string; name: string; size: number } & Pick<Message, "seq" | "channelId" | "createdAt">;

async function contents(request: Request) {
  const header = request.headers.get("content-length");
  const length = header === null ? null : Number(header);
  if (!request.body || (length !== null && (!Number.isSafeInteger(length) || length <= 0))) return null;
  if (length !== null && length > maxBytes) return "too_large";
  const bytes = new Uint8Array(length ?? maxBytes);
  const reader = request.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > bytes.length) {
      await reader.cancel();
      return "too_large";
    }
    bytes.set(value, size);
    size += value.byteLength;
  }
  if (!size || (length !== null && length !== size)) return null;
  return bytes.subarray(0, size);
}

function objectKey({ orgId, id }: FileRef) {
  return `${orgId}/${id}`;
}

async function discard(env: WorkerEnv, files: FileRef[]) {
  if (!files.length) return;
  await env.FILES.delete(files.map(objectKey));
  await env.DB.batch(
    files.map(({ orgId, id }) =>
      env.DB.prepare("DELETE FROM files WHERE org_id = ? AND id = ? AND expires_at IS NOT NULL").bind(orgId, id),
    ),
  );
}

export async function sweepFiles(env: WorkerEnv) {
  const { results } = await env.DB.prepare(`SELECT org_id AS orgId, id FROM files
    WHERE expires_at < unixepoch() ORDER BY expires_at LIMIT 50`).all<FileRef>();
  await discard(env, results);
}

function disposition(name: string) {
  const fallback = name.replace(/[^\w. -]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const base = "/api/app/organizations/:id";

export function registerFiles(app: Hono<Bindings>) {
  app.get(`${base}/files`, async (c) => {
    const before = cursor.safeParse(c.req.query("before"));
    if (!before.success) return c.json({ error: { code: "cursor.invalid", message: "Invalid file cursor" } }, 400);
    const { results } =
      await c.env.DB.prepare(`SELECT files.id, name, size, channel_id AS channelId, seq, created_at AS createdAt
      FROM messages JOIN files ON files.org_id = messages.org_id AND files.id = messages.file_id
      WHERE messages.org_id = ? AND file_id IS NOT NULL AND seq < ? ORDER BY seq DESC LIMIT ?`)
        .bind(c.get("workspace").id, before.data ?? Number.MAX_SAFE_INTEGER, pageSize + 1)
        .all<DriveFile>();
    return c.json({ files: results.slice(0, pageSize), hasMore: results.length > pageSize });
  });

  app.get(`${base}/files/:fileId`, async (c) => {
    const orgId = c.get("workspace").id;
    const id = c.req.param("fileId");
    const file = await c.env.DB.prepare("SELECT name FROM files WHERE org_id = ? AND id = ? AND expires_at IS NULL")
      .bind(orgId, id)
      .first<{ name: string }>();
    if (!file) return c.notFound();
    const object = await c.env.FILES.get(objectKey({ orgId, id })).catch(() => null);
    if (!object) return c.json(unavailable, 503);
    return new Response(object.body, {
      headers: {
        "Content-Type": mediaType,
        "Content-Disposition": disposition(file.name),
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  });

  app.post(`${base}/channels/:channelId/files`, async (c) => {
    const { DB, FILES } = c.env;
    const orgId = c.get("workspace").id;
    const userId = c.get("user").id;
    const channelId = c.req.param("channelId");
    if (!(await hasChannel(DB, orgId, channelId))) return c.notFound();
    const input = upload.safeParse(c.req.query());
    if (!input.success) return c.json({ error: { code: "file.invalid", message: "Invalid file name or ID" } }, 400);
    if (c.req.header("content-type")?.toLowerCase() !== mediaType)
      return c.json({ error: { code: "file.type", message: "Expected application/octet-stream" } }, 415);
    const bytes = await contents(c.req.raw).catch(() => null);
    if (bytes === "too_large")
      return c.json({ error: { code: "body.too_large", message: "File exceeds 10 MiB" } }, 413);
    if (!bytes) return c.json({ error: { code: "file.invalid", message: "Invalid or empty file" } }, 400);

    const { id, name } = input.data;
    const size = bytes.byteLength;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const file = { orgId, id: crypto.randomUUID() };
    // Reserve capacity before writing. Each attempt owns a different R2 key, even for the same message ID.
    const reserved = await DB.prepare(`INSERT INTO files (id, org_id, name, size, digest)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM messages WHERE org_id = ? AND id = ?)
        AND (SELECT count(*) < ? AND coalesce(sum(size), 0) + ? <= ? FROM files WHERE org_id = ?)
      RETURNING id`)
      .bind(file.id, orgId, name, size, digest, orgId, id, teamFiles, size, teamBytes, orgId)
      .first();
    if (reserved) {
      try {
        await FILES.put(objectKey(file), bytes, { sha256: digest });
      } catch {
        c.executionCtx.waitUntil(discard(c.env, [file]));
        return c.json(unavailable, 503);
      }
      // A lost database response is not proof of rollback. Only the sweeper may reclaim an uncertain commit.
      const saved = await DB.batch<Message>([
        DB.prepare(`INSERT INTO messages (id, org_id, channel_id, user_id, text, created_at, file_id)
          SELECT ?, org_id, ?, ?, '', ?, id FROM files WHERE org_id = ? AND id = ? AND expires_at >= unixepoch()
          ON CONFLICT(org_id, id) DO NOTHING RETURNING ${messageColumns}`).bind(
          id,
          channelId,
          userId,
          new Date().toISOString(),
          orgId,
          file.id,
        ),
        DB.prepare(`UPDATE files SET expires_at = NULL WHERE org_id = ? AND id = ?
          AND EXISTS (SELECT 1 FROM messages WHERE org_id = files.org_id AND file_id = files.id)`).bind(orgId, file.id),
      ]).catch(() => null);
      if (!saved) return c.json(unavailable, 503);
      const message = saved[0]?.results[0];
      if (message) {
        c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
        return c.json({ message: { ...message, attachment: { id: file.id, name, size } } }, 201);
      }
    }

    const prior = await DB.prepare(`SELECT ${messageColumns},
        CASE WHEN channel_id = ? AND user_id = ? AND name = ? AND digest = ? THEN file_id END AS fileId
      FROM messages LEFT JOIN files ON files.org_id = messages.org_id AND files.id = messages.file_id
      WHERE messages.org_id = ? AND messages.id = ?`)
      .bind(channelId, userId, name, digest, orgId, id)
      .first<Message & { fileId: string | null }>();
    if (reserved && prior?.fileId !== file.id) c.executionCtx.waitUntil(discard(c.env, [file]));
    if (!prior && reserved) return c.json(unavailable, 503);
    if (!prior) return c.json({ error: { code: "file.limit", message: "Team storage limit reached" } }, 409);
    const { fileId, ...message } = prior;
    if (!fileId) return c.json({ error: { code: "message.conflict", message: "Message ID already used" } }, 409);
    return c.json({ message: { ...message, attachment: { id: fileId, name, size } } });
  });
}
