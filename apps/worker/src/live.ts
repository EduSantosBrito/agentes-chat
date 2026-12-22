import { DurableObject } from "cloudflare:workers";
import type { WorkerEnv } from "../alchemy.run";
import { advanceTurn } from "./agent-chat-turns";
import { broadcast, type Hint } from "./broadcast";

/** One object per workspace holds its sockets. One more per agent request carries that request to its end. */
export class TeamLive extends DurableObject<WorkerEnv> {
  override fetch(request: Request) {
    const { 0: client, 1: server } = new WebSocketPair();
    const scoped = new URL(request.url).searchParams.get("topics") === "1";
    this.ctx.acceptWebSocket(server, scoped ? ["topics"] : []);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Read-only connection");
  }

  override webSocketClose(socket: WebSocket) {
    socket.close(1000);
  }

  refresh(hint: Hint = "refresh") {
    return broadcast(this.ctx.getWebSockets(), (socket) =>
      hint === "messages" && this.ctx.getTags(socket).includes("topics") ? hint : "refresh",
    );
  }

  async runTurn(runId: string): Promise<void> {
    await this.ctx.storage.put("turn", runId);
    await this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm() {
    const runId = await this.ctx.storage.get<string>("turn");
    if (!runId) return;
    const { wait, posted } = await advanceTurn(this.env, runId);
    if (wait === null) await this.ctx.storage.deleteAll();
    else await this.ctx.storage.setAlarm(Date.now() + wait);
    if (posted) await notifyTeam(this.env, posted, "messages");
  }
}

export async function connectLive(env: WorkerEnv, orgId: string, request: Request): Promise<Response> {
  if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return Response.json(
      { error: { code: "live.upgrade_required", message: "WebSocket upgrade required" } },
      { status: 426, headers: { Upgrade: "websocket" } },
    );
  }
  return env.LIVE.getByName(orgId).fetch(request.url, { headers: { Upgrade: "websocket" } });
}

export async function notifyTeam(env: WorkerEnv, orgId: string, hint: Hint = "refresh"): Promise<void> {
  const started = Date.now();
  let failed: number | "rpc";
  try {
    failed = await env.LIVE.getByName(orgId).refresh(hint);
  } catch {
    failed = "rpc";
  }
  const durationMs = Date.now() - started;
  const event = { event: "chat.notify", orgId, hint, failed, durationMs };
  if (failed) console.error(event);
  else if (durationMs > 1000) console.warn(event);
}
