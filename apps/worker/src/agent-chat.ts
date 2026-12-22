import type { Context, Hono } from "hono";
import { z } from "zod";
import type { WorkerEnv } from "../alchemy.run";
import type { Bindings } from "./bindings";
import { hasChannel } from "./chat";
import { chatConnection, connectionFor } from "./codex-config";
import { notifyTeam } from "./live";

const base = "/api/app/organizations/:id/agent-chat";
const channelPath = `${base}/channels/:channelId`;
const perDay = 30;
const dayMs = 86_400_000;

const linkInput = z.strictObject({
  agentId: z.uuid(),
  handle: z
    .string()
    .normalize()
    .regex(/^[\p{L}\p{N}_-]{1,40}$/u),
  follow: z.boolean(),
});
const turnInput = z.strictObject({
  id: z.uuid().toLowerCase(),
  text: z.string().trim().min(1).max(4000),
  confirmed: z.literal(true),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("private"), agentId: z.uuid() }),
    z.strictObject({ kind: z.literal("channel"), channelId: z.uuid(), linkId: z.uuid() }),
  ]),
});

type TurnRow = {
  runId: string;
  id: string;
  text: string;
  createdAt: number;
  status: "pending" | "done" | "failed";
  reply: string | null;
};
const turnColumns = "run_id AS runId, id, text, created_at AS createdAt, status, reply";

function view({ id, text, createdAt, status, reply }: TurnRow) {
  return { id, text, createdAt: new Date(createdAt).toISOString(), status, reply };
}

function refuse(c: Context<Bindings>, status: 400 | 403 | 404 | 409 | 429, code: string, message: string) {
  return c.json({ error: { code: `agent_chat.${code}`, message } }, status);
}

function mentions(text: string, handle: string) {
  const [, named] = /^@([\p{L}\p{N}_-]+)(?![\p{L}\p{N}_-])(?=$|\s|\p{P})/u.exec(text.normalize()) ?? [];
  return named?.toLowerCase() === handle.toLowerCase();
}

/** Each turn runs on its own Durable Object, whose alarm outlives this request. Calling it again starts nothing twice. */
function run(env: WorkerEnv, runId: string) {
  return env.LIVE.getByName(`turn:${runId}`).runTurn(runId);
}

export async function sweepAgentChat(env: WorkerEnv): Promise<void> {
  const { results } = await env.DB.prepare("SELECT run_id AS runId FROM agent_turns WHERE active = 1").all<{
    runId: string;
  }>();
  await Promise.all(results.map(({ runId }) => run(env, runId)));
}

export function registerAgentChat(app: Hono<Bindings>) {
  const connection = (c: Context<Bindings>) => connectionFor(c.env, c.get("workspace").role);

  app.use(channelPath, async (c, next) => {
    if (c.req.method === "PUT" && !chatConnection(c.env)) return refuse(c, 403, "disconnected", "Agent chat is off");
    if (!(await hasChannel(c.env.DB, c.get("workspace").id, c.req.param("channelId")))) return c.notFound();
    if (c.req.method !== "GET" && c.get("workspace").role !== "owner")
      return refuse(c, 403, "forbidden", "Only the owner can choose the channel's agent");
    await next();
  });

  app.get(channelPath, async (c) => {
    const orgId = c.get("workspace").id;
    const channelId = c.req.param("channelId");
    // The name is a copy that a rename or a namesake outdates: only the ID tells the owner which agent this is.
    const source = c.get("workspace").role === "owner" ? ", agent_id AS agentId" : "";
    const [agent, latest] = await Promise.all([
      c.env.DB.prepare(`SELECT id, name, handle, follow${source} FROM channel_agents
        WHERE org_id = ? AND channel_id = ?`)
        .bind(orgId, channelId)
        .first<{ id: string; name: string; handle: string; follow: number; agentId?: string }>(),
      c.env.DB.prepare(`SELECT ${turnColumns} FROM agent_turns
        WHERE org_id = ? AND user_id = ? AND agent_id IS NULL AND channel_id = ? ORDER BY seq DESC LIMIT 1`)
        .bind(orgId, c.get("user").id, channelId)
        .first<TurnRow>(),
    ]);
    return c.json({
      connected: Boolean(connection(c)),
      agent: agent && { ...agent, follow: agent.follow === 1 },
      latest: latest && view(latest),
    });
  });

  // A reply still on its way was asked of the previous agent, so replacing or removing the link ends it.
  const withdraw = (env: WorkerEnv, orgId: string, channelId: string) =>
    env.DB.prepare(`UPDATE agent_turns SET status = 'failed' WHERE org_id = ?1 AND channel_id = ?2
      AND status = 'pending' AND link_id NOT IN
        (SELECT id FROM channel_agents WHERE org_id = ?1 AND channel_id = ?2)`).bind(orgId, channelId);

  app.put(channelPath, async (c) => {
    const input = linkInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return refuse(c, 400, "invalid", "Invalid channel agent");
    const { agentId, handle, follow } = input.data;
    const orgId = c.get("workspace").id;
    const channelId = c.req.param("channelId");
    const [linked] = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO channel_agents
          (id, org_id, channel_id, user_id, agent_id, name, handle, instructions, follow, since_seq)
        SELECT ?, org_id, ?, user_id, id, name, ?, instructions, ?, (SELECT coalesce(max(seq), 0) FROM messages)
        FROM assistants WHERE org_id = ? AND user_id = ? AND id = ?
        ON CONFLICT(org_id, channel_id) DO UPDATE SET id = excluded.id, user_id = excluded.user_id,
          agent_id = excluded.agent_id, name = excluded.name, handle = excluded.handle,
          instructions = excluded.instructions, follow = excluded.follow, since_seq = excluded.since_seq`).bind(
        crypto.randomUUID(),
        channelId,
        handle,
        Number(follow),
        orgId,
        c.get("user").id,
        agentId,
      ),
      withdraw(c.env, orgId, channelId),
    ]);
    if (!linked?.meta.changes) return refuse(c, 404, "missing", "Assistant not found");
    c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
    return c.json({ ok: true });
  });

  app.delete(channelPath, async (c) => {
    const orgId = c.get("workspace").id;
    const channelId = c.req.param("channelId");
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM channel_agents WHERE org_id = ? AND channel_id = ?").bind(orgId, channelId),
      withdraw(c.env, orgId, channelId),
    ]);
    c.executionCtx.waitUntil(notifyTeam(c.env, orgId));
    return c.json({ ok: true });
  });

  app.get(`${base}/private/:agentId`, async (c) => {
    const key = [c.get("workspace").id, c.get("user").id, c.req.param("agentId")];
    const [agent, turns] = await Promise.all([
      c.env.DB.prepare("SELECT 1 FROM assistants WHERE org_id = ? AND user_id = ? AND id = ?")
        .bind(...key)
        .first(),
      c.env.DB.prepare(`SELECT ${turnColumns} FROM agent_turns WHERE org_id = ? AND user_id = ? AND agent_id = ?
        AND channel_id IS NULL ORDER BY seq DESC LIMIT 30`)
        .bind(...key)
        .all<TurnRow>(),
    ]);
    return agent ? c.json({ turns: turns.results.reverse().map(view) }) : c.notFound();
  });

  app.post(`${base}/turns`, async (c) => {
    const input = turnInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return refuse(c, 400, "invalid", "Invalid or unconfirmed request");
    const { id, text, target } = input.data;
    const { DB } = c.env;
    const orgId = c.get("workspace").id;
    const userId = c.get("user").id;
    const { agentId, channelId, linkId } =
      target.kind === "private"
        ? { agentId: target.agentId, channelId: null, linkId: null }
        : { agentId: null, channelId: target.channelId, linkId: target.linkId };

    // A repeated request gets its first answer, whatever changed since.
    const replay = async () => {
      const prior = await DB.prepare(`SELECT ${turnColumns}, text = ? AND agent_id IS ? AND channel_id IS ?
          AND link_id IS ? AS same FROM agent_turns WHERE org_id = ? AND user_id = ? AND id = ?`)
        .bind(text, agentId, channelId, linkId, orgId, userId, id)
        .first<TurnRow & { same: number }>();
      if (!prior) return null;
      if (!prior.same) return refuse(c, 409, "conflict", "Request ID already used");
      if (prior.status === "pending") await run(c.env, prior.runId).catch(() => {});
      return c.json({ turn: view(prior) });
    };
    const repeated = await replay();
    if (repeated) return repeated;
    if (!connection(c))
      return refuse(c, 403, "disconnected", "Only the owner can ask an agent, while agent chat is on");

    if (target.kind === "channel") {
      const link = await DB.prepare("SELECT handle FROM channel_agents WHERE org_id = ? AND channel_id = ? AND id = ?")
        .bind(orgId, channelId, linkId)
        .first<{ handle: string }>();
      if (!link) return refuse(c, 404, "missing", "The channel's agent changed");
      if (!mentions(text, link.handle)) return refuse(c, 400, "invalid", "Start the message with the agent's handle");
    }

    const now = Date.now();
    const today = now - (now % dayMs);
    const runId = crypto.randomUUID();
    const source =
      target.kind === "private"
        ? DB.prepare(`INSERT INTO agent_turns (run_id, org_id, user_id, id, text, created_at, agent_id)
            SELECT ?1, org_id, user_id, ?4, ?5, ?6, id FROM assistants
            WHERE org_id = ?2 AND user_id = ?3 AND id = ?8
              AND (SELECT count(*) FROM agent_turns WHERE user_id = ?3 AND created_at >= ?7) < ${perDay}
            ON CONFLICT DO NOTHING RETURNING ${turnColumns}`).bind(
            runId,
            orgId,
            userId,
            id,
            text,
            now,
            today,
            target.agentId,
          )
        : DB.prepare(`INSERT INTO agent_turns (run_id, org_id, user_id, id, text, created_at, channel_id, link_id)
            SELECT ?1, org_id, ?3, ?4, ?5, ?6, channel_id, id FROM channel_agents
            WHERE org_id = ?2 AND channel_id = ?8 AND id = ?9
              AND (SELECT count(*) FROM agent_turns WHERE user_id = ?3 AND created_at >= ?7) < ${perDay}
              AND NOT EXISTS (SELECT 1 FROM messages WHERE org_id = ?2 AND id = ?4)
            ON CONFLICT DO NOTHING RETURNING ${turnColumns}`).bind(
            runId,
            orgId,
            userId,
            id,
            text,
            now,
            today,
            target.channelId,
            target.linkId,
          );
    const [saved] = await DB.batch<TurnRow>([
      source,
      DB.prepare(`INSERT INTO messages (id, org_id, channel_id, user_id, text, created_at)
        SELECT id, org_id, channel_id, user_id, text, ? FROM agent_turns
        WHERE run_id = ? AND channel_id IS NOT NULL`).bind(new Date(now).toISOString(), runId),
    ]);
    const turn = saved?.results[0];
    if (turn) {
      if (target.kind === "channel") c.executionCtx.waitUntil(notifyTeam(c.env, orgId, "messages"));
      // If this call is lost, the scheduled sweep picks the turn up and ends it.
      await run(c.env, runId).catch(() => console.error({ event: "agent_chat.schedule", runId, orgId }));
      return c.json({ turn: view(turn) }, 202);
    }

    const raced = await replay();
    if (raced) return raced;
    const why = await DB.prepare(`SELECT
        EXISTS (SELECT 1 FROM assistants WHERE org_id = ?1 AND user_id = ?2 AND id = ?4)
          OR EXISTS (SELECT 1 FROM channel_agents WHERE org_id = ?1 AND channel_id = ?5 AND id = ?6) AS offered,
        ?5 IS NOT NULL AND EXISTS (SELECT 1 FROM messages WHERE org_id = ?1 AND id = ?3) AS taken,
        EXISTS (SELECT 1 FROM agent_turns WHERE user_id = ?2 AND active = 1) AS busy`)
      .bind(orgId, userId, id, agentId, channelId, linkId)
      .first<{ offered: number; taken: number; busy: number }>();
    if (!why?.offered) return refuse(c, 404, "missing", "Agent not found");
    if (why.taken) return refuse(c, 409, "conflict", "Request ID already used");
    if (why.busy) return refuse(c, 409, "busy", "Wait for your previous request to finish");
    return refuse(c, 429, "limit", `Limit of ${perDay} requests a day reached`);
  });
}
