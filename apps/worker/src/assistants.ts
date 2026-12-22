import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import type { Bindings } from "./bindings";
import { tokenDigest } from "./invitations";
import { notifyTeam } from "./live";

const base = "/api/app/organizations/:id";
const profile = z.strictObject({
  name: z.string().trim().min(1).max(60),
  provider: z.enum(["codex", "claude", "ollama", "manual"]),
  instructions: z.string().trim().min(1).max(2000),
  memory: z.string().trim().max(2000),
});
const task = z.strictObject({ agentId: z.uuid(), channelId: z.uuid(), prompt: z.string().trim().min(1).max(3000) });
const runInput = task.extend({ id: z.uuid() });
const routineInput = task.extend({ utcHour: z.int().min(0).max(23) });
const answer = z.strictObject({ text: z.string().trim().min(1).max(4000) });
const ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const claim = z.strictObject({ code: ticket });
const complete = answer.extend({ receipt: ticket });
const activeLimit = 30;
const scope = "org_id = ?1 AND user_id = ?2";
const agentFields = "id, name, instructions, memory, provider";
const routineFields = "id, agent_id AS agentId, channel_id AS channelId, prompt, utc_hour AS utcHour";
const runFields = `id, agent_id AS agentId, channel_id AS channelId, agent_name AS agentName,
  provider, prompt, status, output, created_at AS createdAt,
  instructions || char(10,10) || CASE WHEN memory = '' THEN '' ELSE memory || char(10,10) END || prompt AS input`;
const runColumns =
  "org_id, user_id, id, agent_id, channel_id, agent_name, provider, instructions, memory, prompt, created_at";
const capacity = `(SELECT count(*) FROM runs r WHERE r.org_id = a.org_id AND r.user_id = a.user_id
  AND r.status IN ('pending', 'running', 'review')) < ${activeLimit}`;

type AppContext = Context<Bindings>;
function owner(c: AppContext) {
  return [c.get("workspace").id, c.get("user").id] as const;
}

function invalid(c: AppContext) {
  return c.json({ error: { code: "assistant.invalid", message: "Invalid input" } }, 400);
}

function unavailable(c: AppContext) {
  return c.json({ error: { code: "assistant.unavailable", message: "Not available or limit reached" } }, 409);
}

function changed(c: AppContext) {
  c.executionCtx.waitUntil(notifyTeam(c.env, c.get("workspace").id));
  return c.json({ ok: true });
}

export function registerAssistants(app: Hono<Bindings>) {
  app.get(`${base}/assistants`, async (c) => {
    const db = c.env.DB;
    const [agents, runs, routines] = await db.batch([
      db.prepare(`SELECT ${agentFields} FROM assistants WHERE ${scope} ORDER BY name, id`).bind(...owner(c)),
      db
        .prepare(`SELECT ${runFields} FROM runs WHERE ${scope}
        ORDER BY status IN ('published','cancelled'), created_at DESC LIMIT 50`)
        .bind(...owner(c)),
      db.prepare(`SELECT ${routineFields} FROM routines WHERE ${scope} ORDER BY due`).bind(...owner(c)),
    ]);
    return c.json({ agents: agents?.results, runs: runs?.results, routines: routines?.results });
  });

  app.post(`${base}/assistants`, async (c) => {
    const input = profile.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const { name, instructions, memory, provider } = input.data;
    const agent = await c.env.DB.prepare(`INSERT INTO assistants (org_id,user_id,id,name,instructions,memory,provider)
      SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE (SELECT count(*) FROM assistants WHERE ${scope}) < 20
      RETURNING ${agentFields}`)
      .bind(...owner(c), crypto.randomUUID(), name, instructions, memory, provider)
      .first();
    return agent ? c.json({ agent }, 201) : unavailable(c);
  });

  app.put(`${base}/assistants/:agentId`, async (c) => {
    const input = profile.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const { name, instructions, memory, provider } = input.data;
    const agent = await c.env.DB.prepare(`UPDATE assistants SET name=?4,instructions=?5,memory=?6,provider=?7
      WHERE ${scope} AND id=?3 RETURNING ${agentFields}`)
      .bind(...owner(c), c.req.param("agentId"), name, instructions, memory, provider)
      .first();
    return agent ? c.json({ agent }) : c.notFound();
  });

  app.delete(`${base}/assistants/:agentId`, async (c) => {
    const key = [...owner(c), c.req.param("agentId")];
    const [deleted] = await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM assistants WHERE ${scope} AND id=?3`).bind(...key),
      // Its private chat goes with it. The emptied rows still count toward that day's limit.
      c.env.DB.prepare(`UPDATE agent_turns SET text='',reply=NULL WHERE ${scope} AND agent_id=?3`).bind(...key),
    ]);
    // It may have been a channel's agent, which everyone there sees.
    return deleted?.meta.changes ? changed(c) : c.notFound();
  });

  app.post(`${base}/runs`, async (c) => {
    const input = runInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const { id, agentId, channelId, prompt } = input.data;
    const db = c.env.DB;
    const [created, saved] = await db.batch([
      db
        .prepare(`INSERT INTO runs (${runColumns})
        SELECT a.org_id,a.user_id,?3,a.id,?5,a.name,a.provider,a.instructions,a.memory,?6,?7
        FROM assistants a JOIN channels ch ON ch.org_id=a.org_id AND ch.id=?5
        WHERE a.org_id=?1 AND a.user_id=?2 AND a.id=?4 AND ${capacity}
        ON CONFLICT(org_id,user_id,id) DO NOTHING`)
        .bind(...owner(c), id, agentId, channelId, prompt, new Date().toISOString()),
      db
        .prepare(
          `SELECT ${runFields} FROM runs WHERE ${scope} AND id=?3 AND agent_id=?4 AND channel_id=?5 AND prompt=?6`,
        )
        .bind(...owner(c), id, agentId, channelId, prompt),
    ]);
    const run = saved?.results[0];
    return run ? c.json({ run }, created?.meta.changes ? 201 : 200) : unavailable(c);
  });

  app.post(`${base}/runs/:runId/handoff`, async (c) => {
    const code = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 15 * 60_000);
    const updated = await c.env.DB.prepare(`UPDATE runs SET handoff=?4, expires=?5, status='pending'
      WHERE ${scope} AND id=?3 AND status IN ('pending','running') AND provider <> 'manual'`)
      .bind(...owner(c), c.req.param("runId"), tokenDigest(code), expiresAt.getTime())
      .run();
    return updated.meta.changes ? c.json({ code, expiresAt: expiresAt.toISOString() }) : unavailable(c);
  });

  app.post(`${base}/runs/:runId/result`, async (c) => {
    const input = answer.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const saved = await c.env.DB.prepare(`UPDATE runs SET status='review',output=?4,handoff=NULL,expires=NULL
      WHERE ${scope} AND id=?3 AND status IN ('pending','running')`)
      .bind(...owner(c), c.req.param("runId"), input.data.text)
      .run();
    return saved.meta.changes ? c.json({ ok: true }) : unavailable(c);
  });

  app.post(`${base}/runs/:runId/cancel`, async (c) => {
    const stopped = await c.env.DB.prepare(`UPDATE runs SET status='cancelled',output=NULL,handoff=NULL,expires=NULL
      WHERE ${scope} AND id=?3 AND status IN ('pending','running','review')`)
      .bind(...owner(c), c.req.param("runId"))
      .run();
    return stopped.meta.changes ? c.json({ ok: true }) : unavailable(c);
  });

  app.post(`${base}/runs/:runId/publish`, async (c) => {
    const db = c.env.DB;
    const key = [...owner(c), c.req.param("runId")];
    const [posted] = await db.batch([
      db
        .prepare(`INSERT INTO messages (id,org_id,channel_id,user_id,text,created_at,agent_name)
        SELECT ?4,org_id,channel_id,user_id,output,?5,agent_name FROM runs WHERE ${scope} AND id=?3 AND status='review'`)
        .bind(...key, crypto.randomUUID(), new Date().toISOString()),
      db.prepare(`UPDATE runs SET status='published' WHERE ${scope} AND id=?3 AND status='review'`).bind(...key),
    ]);
    return posted?.meta.changes ? changed(c) : unavailable(c);
  });

  app.post(`${base}/routines`, async (c) => {
    const input = routineInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const { agentId, channelId, prompt, utcHour } = input.data;
    const due = new Date();
    due.setUTCHours(utcHour, 0, 0, 0);
    if (due.getTime() <= Date.now()) due.setUTCDate(due.getUTCDate() + 1);
    const routine =
      await c.env.DB.prepare(`INSERT INTO routines (org_id,user_id,id,agent_id,channel_id,prompt,utc_hour,due)
      SELECT ?1,?2,?3,a.id,ch.id,?6,?7,?8 FROM assistants a JOIN channels ch ON ch.org_id=a.org_id AND ch.id=?5
      WHERE a.org_id=?1 AND a.user_id=?2 AND a.id=?4 AND (SELECT count(*) FROM routines WHERE ${scope}) < 10
      RETURNING ${routineFields}`)
        .bind(...owner(c), crypto.randomUUID(), agentId, channelId, prompt, utcHour, due.getTime())
        .first();
    return routine ? c.json({ routine }, 201) : unavailable(c);
  });

  app.delete(`${base}/routines/:routineId`, async (c) => {
    const deleted = await c.env.DB.prepare(`DELETE FROM routines WHERE ${scope} AND id=?3`)
      .bind(...owner(c), c.req.param("routineId"))
      .run();
    return deleted.meta.changes ? c.json({ ok: true }) : c.notFound();
  });
}

export function registerRunner(app: Hono<Bindings>) {
  const denied = { error: { code: "runner.invalid", message: "Invalid or expired code" } };
  app.post("/api/runner/claim", async (c) => {
    const input = claim.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const receipt = randomBytes(32).toString("base64url");
    const row = await c.env.DB.prepare(`UPDATE runs SET handoff=?,status='running',expires=?
      WHERE handoff=? AND status='pending' AND expires>? RETURNING org_id, ${runFields}`)
      .bind(tokenDigest(receipt), Date.now() + 900_000, tokenDigest(input.data.code), Date.now())
      .first<{ org_id: string; input: string; provider: string; agentName: string }>();
    if (!row) return c.json(denied, 401);
    c.executionCtx.waitUntil(notifyTeam(c.env, row.org_id));
    return c.json({ receipt, input: row.input, agentName: row.agentName, provider: row.provider });
  });
  app.post("/api/runner/complete", async (c) => {
    const input = complete.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return invalid(c);
    const row = await c.env.DB.prepare(`UPDATE runs SET status='review',output=?,handoff=NULL,expires=NULL
      WHERE handoff=? AND status='running' AND expires>? RETURNING org_id`)
      .bind(input.data.text, tokenDigest(input.data.receipt), Date.now())
      .first<{ org_id: string }>();
    if (!row) return c.json(denied, 401);
    c.executionCtx.waitUntil(notifyTeam(c.env, row.org_id));
    return c.json({ ok: true });
  });
}

export async function dueRoutines(env: WorkerEnv, now: number) {
  const db = env.DB;
  const { results } = await db
    .prepare("SELECT id, org_id, due FROM routines WHERE due <= ? ORDER BY due LIMIT 30")
    .bind(now)
    .all<{ id: string; org_id: string; due: number }>();
  const orgs = new Set<string>();
  for (const row of results) {
    const [saved] = await db.batch([
      db
        .prepare(`INSERT INTO runs (${runColumns})
        SELECT a.org_id,a.user_id,?,a.id,t.channel_id,a.name,a.provider,a.instructions,a.memory,t.prompt,?
        FROM routines t JOIN assistants a ON a.org_id=t.org_id AND a.user_id=t.user_id AND a.id=t.agent_id
        WHERE t.id=? AND t.due=? AND ${capacity}`)
        .bind(crypto.randomUUID(), new Date(now).toISOString(), row.id, row.due),
      db
        .prepare(`UPDATE routines SET due=? WHERE id=? AND due=?`)
        .bind(row.due + (Math.floor((now - row.due) / 86_400_000) + 1) * 86_400_000, row.id, row.due),
    ]);
    if (saved?.meta.changes) orgs.add(row.org_id);
  }
  await Promise.all([...orgs].map((id) => notifyTeam(env, id)));
}
