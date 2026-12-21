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
import { messagesKey, type TeamChannel, type TeamMessage, teamApi, useTeamMessages } from "./api";
import { Download, useAttachment } from "./Files";

type ConversationProps = { orgId: string; channel: TeamChannel };

export function Conversation({
  orgId,
  channel,
  members,
  userId,
}: ConversationProps & { members: Member[]; userId: string }) {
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
          const author = message.agentName ? t("teamChat.author", { agent: message.agentName, person }) : person;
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

// Keep each channel's draft until the server answers. A retry of unchanged text reuses the same id.
export function TeamComposer({ orgId, channel }: ConversationProps) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, { text: string; id?: string }>>({});
  const draft = drafts[channel.id];
  const value = draft?.text ?? "";
  const limit = useTextLimit(4000);
  const attachment = useAttachment(orgId, channel);
  const send = useMutation({
    meta: { silent: true },
    mutationFn: ({ channelId, ...body }: Pick<TeamMessage, "channelId" | "id" | "text">) =>
      teamApi.send(orgId, channelId, body),
    onSuccess: ({ message }) => {
      setDrafts((all) => ({ ...all, [message.channelId]: { text: "" } }));
      void cache.invalidateQueries({ queryKey: messagesKey(orgId, message.channelId) });
    },
  });
  const label = t("channel.composerLabel", { channel: channel.name });
  const failed = send.isError && send.variables.channelId === channel.id && send.variables.id === draft?.id;
  return (
    <div className="channel__composer">
      <Locked when={send.isPending}>
        <Composer
          key={channel.id}
          label={label}
          placeholder={label}
          sendLabel={t("channel.send")}
          add={{ button: t("composer.add.button"), tip: t("channel.attach") }}
          attachLabel={t("channel.attach")}
          onFiles={attachment.onFiles}
          value={value}
          onChange={(text) => setDrafts({ ...drafts, [channel.id]: { text } })}
          sendBlocked={overLimit(value, limit)}
          notice={
            failed ? (
              <span role="alert">{errorText(t, send.error)}</span>
            ) : (
              limitShown(value, limit) && <LimitLine value={value} limit={limit} />
            )
          }
          onSend={(text) => {
            const id = draft?.id ?? crypto.randomUUID();
            setDrafts({ ...drafts, [channel.id]: { text: value, id } });
            send.mutate({ id, text, channelId: channel.id });
          }}
        />
      </Locked>
      {attachment.dialog}
    </div>
  );
}
