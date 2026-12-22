import { ApiError, createRequester, enc } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { messagesKey, teamKey } from "../api";

export type Turn = {
  id: string;
  text: string;
  createdAt: string;
  status: "pending" | "done" | "failed";
  reply: string | null;
};
/**
 * `id` is the link's own: any change to the channel's agent makes a new one. `agentId` is the agent it was copied from,
 * sent to the owner alone.
 */
export type ChannelAgent = { id: string; agentId?: string; name: string; handle: string; follow: boolean };
export type ChannelAgentState = { connected: boolean; agent: ChannelAgent | null; latest: Turn | null };
type Target = { kind: "private"; agentId: string } | { kind: "channel"; channelId: string; linkId: string };
/** The owner's consent lasts for this page load only. */
export type Consent = { has: (id: string) => boolean; give: (id: string) => void };

const request = createRequester();
export const agentChatKey = (orgId: string) => [...teamKey(orgId), "agent-chat"];
export const channelAgentKey = (orgId: string, userId: string, channelId: string) => [
  ...agentChatKey(orgId),
  userId,
  "channel",
  channelId,
];

export function agentChatApi(orgId: string) {
  const root = `/api/app/organizations/${enc(orgId)}/agent-chat`;
  const link = (channelId: string) => `${root}/channels/${enc(channelId)}`;
  return {
    channel: (channelId: string) => request<ChannelAgentState>(link(channelId)),
    link: (channelId: string, json: { agentId: string; handle: string; follow: boolean }) =>
      request(link(channelId), { method: "PUT", json }),
    unlink: (channelId: string) => request(link(channelId), { method: "DELETE" }),
    history: async (agentId: string) => (await request<{ turns: Turn[] }>(`${root}/private/${enc(agentId)}`)).turns,
    ask: async (id: string, text: string, target: Target) =>
      (await request<{ turn: Turn }>(`${root}/turns`, { json: { id, text, confirmed: true, target } })).turn,
  };
}

export const pollWhile = (pending: boolean | undefined) => (pending ? 3000 : false);

export function useChannelAgent(orgId: string, userId: string, channelId: string, enabled: boolean) {
  const cache = useQueryClient();
  const queryKey = channelAgentKey(orgId, userId, channelId);
  return useQuery({
    queryKey,
    enabled,
    queryFn: async () => {
      const before = cache.getQueryData<ChannelAgentState>(queryKey)?.latest;
      const state = await agentChatApi(orgId).channel(channelId);
      // The live socket may be down: the end of a turn brings its reply on its own.
      const waiting = state.latest?.id === before?.id && state.latest?.status === "pending";
      if (before?.status === "pending" && !waiting)
        void cache.invalidateQueries({ queryKey: messagesKey(orgId, channelId) });
      return state;
    },
    refetchInterval: (query) => pollWhile(query.state.data?.latest?.status === "pending"),
  });
}

const HANDLE = /^[\p{L}\p{N}_-]{1,40}$/u;
export const isHandle = (value: string) => value.length <= 40 && HANDLE.test(value);

export function handleOf(name: string) {
  const words = name
    .normalize()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "");
  return words.slice(0, 40).replace(/^-+|-+$/g, "");
}

/** The server's own rule: the message starts with the agent's whole handle. */
export function callsAgent(text: string, handle: string) {
  const [, named] = /^@([\p{L}\p{N}_-]+)(?![\p{L}\p{N}_-])(?=$|\s|\p{P})/u.exec(text.trim().normalize()) ?? [];
  return named?.toLowerCase() === handle.normalize().toLowerCase();
}

export function askErrorText(t: TFunction, error: unknown) {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status === 403) return t("agentChat.disconnected");
  if (status === 404) return t("agentChat.changed");
  if (status === 409) return t("agentChat.busy");
  if (status === 429) return t("agentChat.limit");
  return errorText(t, error);
}
