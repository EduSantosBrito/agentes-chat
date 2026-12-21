import type { Hono } from "hono";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import type { Bindings } from "./bindings";
import { destroy, execute, isolated, provision, type Reservation, type Result } from "./boat-api";
import { notifyTeam } from "./live";

const path = "/api/app/organizations/:id/boat";
const input = z.strictObject({
  id: z.uuid().toLowerCase(),
  command: z
    .string()
    .max(2000)
    .refine((value) => value.trim() !== "" && !value.includes("\0")),
  confirmed: z.literal(true),
});
const restricted = input.transform((task) => ({ ...task, network: "deny" as const }));
const standard = input.extend({ network: z.literal("standard") });
type Task = z.infer<typeof restricted> | z.infer<typeof standard>;
const failed: Result = { status: "failed", output: "" };
const cleanupFields = "run_id AS runId, org_id AS orgId, sandbox_id AS sandboxId, created_at AS createdAt";
type Cleanup = Reservation & { orgId: string };

function apiKey(env: WorkerEnv) {
  return env.BOAT_ENABLED === "true" && "BOAT_API_KEY" in env && typeof env.BOAT_API_KEY === "string"
    ? env.BOAT_API_KEY.trim()
    : "";
}

async function cleanup(env: WorkerEnv, job: Cleanup, rejected = false) {
  const key = apiKey(env);
  if (rejected || (key && (await destroy(key, job).catch(() => false)))) {
    await env.DB.prepare("UPDATE boat_jobs SET active = 0 WHERE run_id = ? AND active = 1").bind(job.runId).run();
  }
  await notifyTeam(env, job.orgId);
}

async function run(env: WorkerEnv, key: string, runId: string, task: Task) {
  const receipt = await provision(key, runId, task.network).catch(() => ({ kind: "unknown", id: null }) as const);
  // Cancellation owns deletion once it can see a sandbox id. Before that, the creator still owns it.
  const job = await env.DB.prepare(`UPDATE boat_jobs SET sandbox_id = ?,
    status = CASE WHEN status = 'cancelled' THEN status ELSE ? END
    WHERE run_id = ? AND active = 1 AND status IN ('starting', 'cancelled')
    RETURNING ${cleanupFields}, status`)
    .bind(receipt.id, receipt.kind === "created" ? "starting" : "failed", runId)
    .first<Cleanup & { status: "starting" | "cancelled" | "failed" }>();
  if (!job) return;
  if (job.status !== "starting" || receipt.kind !== "created") return cleanup(env, job, receipt.kind === "rejected");

  let result = failed;
  if (task.network === "standard" || (await isolated(key, receipt.id).catch(() => false))) {
    const claimed = await env.DB.prepare(`UPDATE boat_jobs SET status = 'running'
      WHERE run_id = ? AND status = 'starting' RETURNING run_id`)
      .bind(runId)
      .first();
    if (!claimed) return;
    result = await execute(key, receipt.id, task.command).catch(() => failed);
  }
  const saved = await env.DB.prepare(`UPDATE boat_jobs SET status = ?, output = ?
    WHERE run_id = ? AND status IN ('starting', 'running') RETURNING run_id`)
    .bind(result.status, result.output, runId)
    .first();
  if (saved) await cleanup(env, job);
}

export async function sweepBoat(env: WorkerEnv): Promise<void> {
  if (!apiKey(env)) return;
  // A stale request may have already dispatched its command. Cron only cleans up, never retries work.
  const { results } = await env.DB.prepare(`UPDATE boat_jobs SET
    status = CASE WHEN status IN ('starting', 'running') THEN 'failed' ELSE status END
    WHERE active = 1 AND created_at < ? RETURNING ${cleanupFields}`)
    .bind(Date.now() - 35_000)
    .all<Cleanup>();
  await Promise.all(results.map((job) => cleanup(env, job)));
}

export function registerBoat(app: Hono<Bindings>) {
  app.use(`${path}/*`, async (c, next) => {
    if (c.env.BOAT_NETWORK === "standard" && c.get("workspace").role !== "owner") {
      return c.json({ error: { code: "boat.forbidden", message: "Only the owner can use standard networking" } }, 403);
    }
    await next();
  });

  app.get(path, async (c) => {
    const { results } = await c.env.DB.prepare(`SELECT id, command, output, created_at AS createdAt,
      CASE WHEN active = 1 AND status NOT IN ('starting', 'running') THEN 'stopping' ELSE status END AS status
      FROM boat_jobs WHERE org_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10`)
      .bind(c.get("workspace").id, c.get("user").id)
      .all();
    return c.json({ enabled: Boolean(apiKey(c.env)), jobs: results });
  });

  app.post(path, async (c) => {
    const key = apiKey(c.env);
    if (!key) return c.json({ error: { code: "boat.disabled", message: "Boat is disabled" } }, 403);
    const schema = c.env.BOAT_NETWORK === "standard" ? standard : restricted;
    const request = schema.safeParse(await c.req.json().catch(() => null));
    if (!request.success)
      return c.json({ error: { code: "boat.invalid", message: "Invalid or unconfirmed task" } }, 400);
    const { id, command, network } = request.data;
    const orgId = c.get("workspace").id;
    const userId = c.get("user").id;
    const runId = crypto.randomUUID();
    const saved =
      await c.env.DB.prepare(`INSERT INTO boat_jobs (org_id, user_id, id, run_id, command, network, created_at, status)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'starting' WHERE (SELECT count(*) FROM boat_jobs WHERE active = 1) < 3
      ON CONFLICT DO NOTHING RETURNING id`)
        .bind(orgId, userId, id, runId, command, network, Date.now())
        .first();
    if (saved) {
      c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
      c.executionCtx.waitUntil(run(c.env, key, runId, request.data));
    } else {
      const retry = await c.env.DB.prepare(
        `SELECT 1 FROM boat_jobs WHERE org_id = ? AND user_id = ? AND id = ? AND command = ? AND network = ?`,
      )
        .bind(orgId, userId, id, command, network)
        .first();
      if (!retry) return c.json({ error: { code: "boat.conflict", message: "Task ID or sandbox slot in use" } }, 409);
    }
    return c.json({ id }, 202);
  });

  app.post(`${path}/:jobId/cancel`, async (c) => {
    const id = c.req.param("jobId").toLowerCase();
    const job = await c.env.DB.prepare(`UPDATE boat_jobs SET status = 'cancelled'
      WHERE org_id = ? AND user_id = ? AND id = ? AND status IN ('starting', 'running') RETURNING ${cleanupFields}`)
      .bind(c.get("workspace").id, c.get("user").id, id)
      .first<Cleanup>();
    if (!job) return c.json({ error: { code: "boat.missing", message: "No active task found" } }, 404);
    c.executionCtx.waitUntil(job.sandboxId ? cleanup(c.env, job) : notifyTeam(c.env, job.orgId));
    return c.json({ id });
  });
}
