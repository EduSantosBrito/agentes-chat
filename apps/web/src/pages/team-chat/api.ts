import { BACKOFF_MS, createRequester, enc, type SocketLike } from "@agenteschat/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { SocketFactoryContext } from "@/realtime/context";

export type TeamChannel = { id: string; name: string };
export type TeamMessage = {
  id: string;
  seq: number;
  channelId: string;
  attachment?: { id: string; name: string; size: number };
  agentName?: string;
  /** The agent answered on its own. Without it, the member named beside the agent approved the reply. */
  automatic?: true;
  userId: string;
  text: string;
  createdAt: string;
};
type Page = { messages: TeamMessage[]; hasMore: boolean };

const request = createRequester();
const workspace = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
const channels = (orgId: string) => `${workspace(orgId)}/channels`;
const messages = (orgId: string, channelId: string) => `${channels(orgId)}/${enc(channelId)}/messages`;

export const teamKey = (orgId: string) => ["team-chat", orgId];
export const channelsKey = (orgId: string) => [...teamKey(orgId), "channels"];
export const messagesKey = (orgId: string, channelId: string) => [...teamKey(orgId), "messages", channelId];

export const teamApi = {
  async channels(orgId: string) {
    return (await request<{ channels: TeamChannel[] }>(channels(orgId))).channels;
  },
  create(orgId: string, name: string) {
    return request<{ channel: TeamChannel }>(channels(orgId), { json: { name } });
  },
  invite(orgId: string, email: string) {
    return request<{ url: string; expiresAt: string }>(`${workspace(orgId)}/invitations`, { json: { email } });
  },
  page(orgId: string, channelId: string, before?: number, signal?: AbortSignal) {
    return request<Page>(messages(orgId, channelId), { query: { before }, signal });
  },
  send(orgId: string, channelId: string, draft: Pick<TeamMessage, "id" | "text">) {
    return request<{ message: TeamMessage }>(messages(orgId, channelId), { json: draft });
  },
};

// A reconnect can span more than one page. Walk back to the last seen sequence before appending anything.
export function useTeamMessages(orgId: string, channelId: string) {
  const cache = useQueryClient();
  const queryKey = messagesKey(orgId, channelId);
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const known = cache.getQueryData<Page>(queryKey);
      const last = known?.messages.at(-1);
      let page = await teamApi.page(orgId, channelId, undefined, signal);
      if (!known || !last) return page;
      const newer = [];
      while (true) {
        newer.push(page.messages.filter((m) => m.seq > last.seq));
        const first = page.messages[0];
        if (!page.hasMore || !first || first.seq <= last.seq) break;
        page = await teamApi.page(orgId, channelId, first.seq, signal);
      }
      return { messages: known.messages.concat(newer.reverse().flat()), hasMore: known.hasMore };
    },
  });
}

export function useTeamLive(orgId: string) {
  const socket = useContext(SocketFactoryContext);
  const cache = useQueryClient();
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    const url = new URL(`${workspace(orgId)}/live`, window.location.origin);
    url.searchParams.set("topics", "1");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    let current: SocketLike;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const refresh = () => void cache.invalidateQueries({ queryKey: teamKey(orgId) });
    const resume = () => {
      if (!document.hidden) refresh();
    };
    const connect = () => {
      current = socket(url.href);
      current.onopen = () => {
        attempt = 0;
        setReconnecting(false);
        refresh();
      };
      current.onmessage = ({ data }) => {
        if (data === "refresh") refresh();
        if (data === "messages") void cache.invalidateQueries({ queryKey: [...teamKey(orgId), "messages"] });
      };
      current.onclose = () => {
        setReconnecting(true);
        // The browser hides the upgrade status. An authenticated read lets the app handle an expired session.
        void cache.invalidateQueries({ queryKey: [...teamKey(orgId), "members"] });
        timer = setTimeout(connect, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
      };
    };
    connect();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      clearTimeout(timer);
      current.onclose = current.onopen = current.onmessage = null;
      current.close();
    };
  }, [cache, orgId, socket]);
  return reconnecting;
}
