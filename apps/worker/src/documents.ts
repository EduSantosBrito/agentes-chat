import type { Hono } from "hono";
import { z } from "zod";
import type { Bindings } from "./bindings";
import { notifyTeam } from "./live";

const collection = "/api/app/organizations/:id/documents";
const revision = z.int().positive();
const draft = z.strictObject({ title: z.string().trim().min(1).max(100), body: z.string().max(4000) });
const changes = draft.extend({ revision });
const fields = "id,title,body,revision,editor_id AS editorId,updated_at AS updatedAt";
const invalid = { error: { code: "document.invalid", message: "Invalid document" } };
const conflict = { error: { code: "document.conflict", message: "Document changed or removed" } };

export function registerDocuments(app: Hono<Bindings>) {
  app.get(collection, async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT ${fields} FROM documents WHERE org_id=? ORDER BY updated_at DESC,id`,
    )
      .bind(c.get("workspace").id)
      .all();
    return c.json({ documents: results });
  });
  app.post(collection, async (c) => {
    const input = draft.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json(invalid, 400);
    const orgId = c.get("workspace").id;
    const doc = await c.env.DB.prepare(`INSERT INTO documents(id,org_id,editor_id,title,body,updated_at)
      SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT count(*) FROM documents WHERE org_id=?2)<100 RETURNING ${fields}`)
      .bind(crypto.randomUUID(), orgId, c.get("user").id, input.data.title, input.data.body, new Date().toISOString())
      .first();
    if (!doc) return c.json({ error: { code: "document.limit", message: "Document limit reached" } }, 409);
    c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
    return c.json({ document: doc }, 201);
  });
  app.put(`${collection}/:docId`, async (c) => {
    const input = changes.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json(invalid, 400);
    const orgId = c.get("workspace").id;
    const doc = await c.env.DB.prepare(`UPDATE documents SET title=?,body=?,updated_at=?,editor_id=?,revision=revision+1
      WHERE org_id=? AND id=? AND revision=? RETURNING ${fields}`)
      .bind(
        input.data.title,
        input.data.body,
        new Date().toISOString(),
        c.get("user").id,
        orgId,
        c.req.param("docId"),
        input.data.revision,
      )
      .first();
    if (!doc) return c.json(conflict, 409);
    c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
    return c.json({ document: doc });
  });
  app.delete(`${collection}/:docId`, async (c) => {
    const expected = revision.safeParse(Number(c.req.query("revision")));
    if (!expected.success) return c.json(invalid, 400);
    const orgId = c.get("workspace").id;
    const deleted = await c.env.DB.prepare("DELETE FROM documents WHERE org_id=? AND id=? AND revision=?")
      .bind(orgId, c.req.param("docId"), expected.data)
      .run();
    if (!deleted.meta.changes) return c.json(conflict, 409);
    c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
    return c.json({ ok: true });
  });
}
