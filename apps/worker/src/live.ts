import { DurableObject } from "cloudflare:workers";
import type { WorkerEnv } from "../alchemy.run";

export class TeamLive extends DurableObject {
  override fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Read-only connection");
  }

  refresh() {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN) socket.send("refresh");
    }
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

export async function notifyTeam(env: WorkerEnv, orgId: string): Promise<void> {
  await env.LIVE.getByName(orgId).refresh();
}
