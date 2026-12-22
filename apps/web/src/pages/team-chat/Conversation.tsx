import type { Member } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { dateFormat, formatFullDate } from "@agenteschat/client/lib/format";
import {
  Avatar,
  Button,
  Composer,
  EmptyState,
  LimitLine,
  Locked,
  limitShown,
  Message,
  MessageText,
  overLimit,
} from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingConversation } from "@/components/Loading";
import { useTextLimit } from "@/hooks/useTextLimit";
import {
  agentChatApi,
  askErrorText,
  type ChannelAgent,
  type ChannelAgentState,
  type Consent,
  callsAgent,
  channelAgentKey,
  type Turn,
  type useChannelAgent,
} from "./agent-chat/api";
import { AskChannelAgent } from "./agent-chat/Terms";
import { messagesKey, type TeamChannel, type TeamMessage, teamApi, useTeamMessages } from "./api";
import { Download, useAttachment } from "./Files";

type ConversationProps = { orgId: string; channel: TeamChannel };

export function Conversation({
  orgId,
  channel,
  members,
  userId,
  latest: turn,
}: ConversationProps & { members: Member[]; userId: string; latest?: Turn }) {
  const { t, i18n } = useTranslation();
  const recent = useTeamMessages(orgId, channel.id);
  const own = (message: TeamMessage) => !message.agentName && message.userId === userId;
  const [history, setHistory] = useState<TeamMessage[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const prepend = useRef<number | null>(null);
  const older = useMutation({
    mutationFn: (before: number) => teamApi.page(orgId, channel.id, before),
    onSuccess: (page) => {
      prepend.current = list.current?.scrollHeight ?? null;
      setHistory((previous) => page.messages.concat(previous));
    },
  });
  const latest = recent.data?.messages.at(-1);
  const shown = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    if (prepend.current !== null) {
      box.scrollTop += box.scrollHeight - prepend.current;
      prepend.current = null;
    } else if (shown.current !== latest?.id && (!away || (latest && own(latest)))) {
      box.scrollTop = box.scrollHeight;
    }
    shown.current = latest?.id;
  });

  if (!recent.data)
    return recent.isError ? <ErrorState error={recent.error} onRetry={recent.refetch} /> : <LoadingConversation />;
  const rows = history.concat(recent.data.messages);
  const first = rows[0];
  const clock = dateFormat(i18n.language, { dateStyle: "short", timeStyle: "short" });

  return (
    <>
      {recent.isError && <ErrorState error={recent.error} onRetry={recent.refetch} />}
      <div
        ref={list}
        className="channel__messages team-chat__messages"
        data-manual-anchor="page"
        role="log"
        aria-label={t("channel.messages")}
        onScroll={({ currentTarget: box }) => setAway(box.scrollHeight - box.scrollTop - box.clientHeight > 24)}
      >
        {first && (older.data?.hasMore ?? recent.data.hasMore) && (
          <div className="team-chat__center">
            <Button icon="arrowUp" size="sm" onClick={() => older.mutate(first.seq)} loading={older.isPending}>
              {t("channel.loadOlder")}
            </Button>
          </div>
        )}
        {!first && <EmptyState icon="channel">{t("chat.sayHiChannel", { channel: channel.name })}</EmptyState>}
        {rows.map((message) => {
          const member = members.find((m) => m.userId === message.userId);
          const person = member?.name ?? t("channel.unknownPerson");
          const author = message.agentName
            ? t(message.automatic ? "agentChat.author" : "teamChat.author", { agent: message.agentName, person })
            : person;
          return (
            <Message
              key={message.id}
              avatar={
                message.agentName ? (
                  <Avatar name={message.agentName} kind="agent" />
                ) : (
                  <Avatar name={person} imageUrl={member?.image} />
                )
              }
              author={author}
              agent={!!message.agentName}
              own={own(message)}
              time={<time dateTime={message.createdAt}>{clock.format(new Date(message.createdAt))}</time>}
              meta={formatFullDate(i18n.language, message.createdAt)}
              foot={
                turn?.id === message.id &&
                turn.status !== "done" && (
                  <span role={turn.status === "failed" ? "alert" : "status"}>
                    {t(turn.status === "failed" ? "agentChat.failed" : "agentChat.working")}
                  </span>
                )
              }
            >
              {message.text && <MessageText>{message.text}</MessageText>}
              {message.attachment && <Download orgId={orgId} file={message.attachment} />}
            </Message>
          );
        })}
      </div>
      {away && (
        <div className="team-chat__center">
          <Button
            size="sm"
            icon="arrowDown"
            onClick={() => {
              const box = list.current;
              if (box) box.scrollTop = box.scrollHeight;
            }}
          >
            {t("channel.toLatest")}
          </Button>
        </div>
      )}
    </>
  );
}

type Draft = { text: string; id?: string; linkId?: string };
type Sending = { channelId: string; id: string; text: string; linkId?: string };

// Keep each channel's draft until the server answers. A retry of unchanged text reuses the same id.
export function TeamComposer({
  orgId,
  channel,
  userId,
  assistant,
  consent,
}: ConversationProps & { userId: string; assistant: ReturnType<typeof useChannelAgent>; consent: Consent }) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [asking, setAsking] = useState<{ channelId: string; agent: ChannelAgent; text: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const agent = assistant.data?.agent;
  const connected = assistant.data?.connected;
  const turn = assistant.data?.latest;
  const saved = drafts[channel.id];
  // The server may have it already, when only the answer to sending it was lost.
  const draft = saved?.id && saved.id === turn?.id ? undefined : saved;
  const value = draft?.text ?? "";
  const setText = (text: string) => setDrafts({ ...drafts, [channel.id]: { text } });
  const limit = useTextLimit(4000);
  const attachment = useAttachment(orgId, channel);
  const send = useMutation({
    meta: { silent: true },
    mutationFn: async ({ channelId, linkId, id, text }: Sending) => {
      if (linkId) return agentChatApi(orgId).ask(id, text, { kind: "channel", channelId, linkId });
      await teamApi.send(orgId, channelId, { id, text });
    },
    onSuccess: (latest, { channelId }) => {
      setDrafts((all) => ({ ...all, [channelId]: { text: "" } }));
      if (latest)
        cache.setQueryData<ChannelAgentState>(
          channelAgentKey(orgId, userId, channelId),
          (state) => state && { ...state, latest },
        );
      void cache.invalidateQueries({ queryKey: messagesKey(orgId, channelId) });
    },
    onSettled: (_turn, error, { channelId, linkId }) => {
      if (!linkId) return;
      void cache.invalidateQueries({ queryKey: channelAgentKey(orgId, userId, channelId) });
      if (error) void cache.invalidateQueries({ queryKey: messagesKey(orgId, channelId) });
    },
  });
  const submit = (text: string, linkId?: string) => {
    // Another agent is another request. An ordinary message may take over the id of one that never got an answer.
    const id = draft?.id && (!linkId || draft.linkId === linkId) ? draft.id : crypto.randomUUID();
    setDrafts({ ...drafts, [channel.id]: { text: value, id, linkId } });
    send.mutate({ id, text, channelId: channel.id, linkId });
  };
  const calls = !!agent && !!connected && callsAgent(value, agent.handle);
  const waiting = calls && turn?.status === "pending";
  // Until the channel's agent is known, a mention would go out as an ordinary message that nobody answers.
  const unknown = assistant.isLoading && value.trim().startsWith("@");
  const label = t("channel.composerLabel", { channel: channel.name });
  const failed = send.isError && send.variables.channelId === channel.id && send.variables.id === draft?.id;
  return (
    <div className="channel__composer">
      <Locked when={send.isPending}>
        <Composer
          key={channel.id}
          textareaRef={box}
          label={label}
          placeholder={label}
          sendLabel={t("channel.send")}
          add={{ button: t("composer.add.button"), tip: t("channel.attach") }}
          attachLabel={t("channel.attach")}
          onFiles={attachment.onFiles}
          value={value}
          onChange={setText}
          sendBlocked={overLimit(value, limit) || waiting || unknown}
          mentions={
            agent && connected
              ? {
                  listLabel: t("agentChat.channelAgent"),
                  search: (query) =>
                    /^@\S*$/.test(value) && agent.handle.toLowerCase().startsWith(query.normalize().toLowerCase())
                      ? [
                          {
                            key: agent.id,
                            insert: agent.handle,
                            label: `@${agent.handle}`,
                            description: agent.name,
                            leading: <Avatar name={agent.name} kind="agent" size="sm" />,
                          },
                        ]
                      : [],
                }
              : undefined
          }
          pills={
            agent ? (
              <>
                {connected && (
                  <Button
                    size="sm"
                    icon="at"
                    wrap
                    onClick={() => {
                      if (!callsAgent(value, agent.handle)) setText(`@${agent.handle} ${value}`);
                      box.current?.focus();
                    }}
                  >
                    {t("agentChat.mention", { handle: agent.handle })}
                  </Button>
                )}
                <span className="team-chat__hint small muted">
                  {t(agent.follow ? "agentChat.readsRecent" : "agentChat.readsMention")}
                  {!connected && ` · ${t("agentChat.notConnected", { handle: agent.handle })}`}
                </span>
              </>
            ) : (
              assistant.isError &&
              !assistant.data && (
                <>
                  <span role="status" className="team-chat__hint small muted">
                    {t("agentChat.checkFailed")}
                  </span>
                  <Button size="sm" loading={assistant.isFetching} onClick={() => assistant.refetch()}>
                    {t("common.retry")}
                  </Button>
                </>
              )
            )
          }
          notice={
            failed
              ? send.variables.linkId
                ? askErrorText(t, send.error)
                : errorText(t, send.error)
              : waiting
                ? t("agentChat.wait", { handle: agent.handle })
                : limitShown(value, limit) && <LimitLine value={value} limit={limit} />
          }
          onSend={(text) => {
            if (!calls) submit(text);
            else if (consent.has(agent.id)) submit(text, agent.id);
            else setAsking({ channelId: channel.id, agent, text });
          }}
        />
      </Locked>
      {attachment.dialog}
      {asking?.channelId === channel.id && (
        <AskChannelAgent
          agent={asking.agent}
          channel={channel}
          close={() => setAsking(null)}
          accept={() => {
            consent.give(asking.agent.id);
            setAsking(null);
            submit(asking.text, asking.agent.id);
          }}
        />
      )}
    </div>
  );
}
