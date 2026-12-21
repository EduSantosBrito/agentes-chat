import type { OrgSummary } from "@agenteschat/client";
import type { TeamChannel, TeamMessage } from "@/pages/team-chat/api";
import { ENG_ID, GENERAL_ID, NOW, ORG_ID } from "../fake-api";

export const team: OrgSummary = {
  id: ORG_ID,
  name: "Acme",
  role: "owner",
  teamChat: { generalChannelId: GENERAL_ID },
};

export function line(seq: number, text: string, userId = "u-joao"): TeamMessage {
  return {
    id: `line-${seq}`,
    seq,
    channelId: GENERAL_ID,
    userId,
    text,
    createdAt: new Date(NOW.getTime() + seq * 1000).toISOString(),
  };
}

export function serveTeam({
  messages = [],
  channels = [
    { id: GENERAL_ID, name: "general" },
    { id: ENG_ID, name: "engineering" },
  ],
  post,
  handle,
}: {
  handle?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;
  messages?: TeamMessage[];
  channels?: TeamChannel[];
  post?: (path: string, body: string) => Response;
} = {}) {
  const root = `/api/app/organizations/${ORG_ID}`;
  const real = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
      if (!url.pathname.startsWith("/api/")) return real(input, init);
      const response = handle?.(url, init ?? {});
      if (response) return response;
      if (init?.method === "POST" && post) return post(url.pathname, String(init.body));
      if (url.pathname === `${root}/channels`) return Response.json({ channels });
      const channel = channels.find(({ id }) => url.pathname === `${root}/channels/${id}/messages`);
      if (channel) {
        const before = Number(url.searchParams.get("before") ?? Infinity);
        const rows = messages.filter((row) => row.channelId === channel.id && row.seq < before);
        return Response.json({ messages: rows.slice(-50), hasMore: rows.length > 50 });
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: real.preconnect },
  );
  return () => {
    globalThis.fetch = real;
  };
}
