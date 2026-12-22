import type { User } from "@agenteschat/client";
import { dateFormat, formatFullDate } from "@agenteschat/client/lib/format";
import {
  Avatar,
  Button,
  Composer,
  DialogBody,
  DialogFooter,
  EmptyState,
  LimitLine,
  Locked,
  limitShown,
  Message,
  MessageText,
  Notice,
  overLimit,
  useUnsavedInDialog,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useTextLimit } from "@/hooks/useTextLimit";
import type { Agent } from "../assistants/api";
import { agentChatApi, agentChatKey, askErrorText, type Consent, pollWhile, type Turn } from "./api";
import { PrivateTerms } from "./Terms";

/** One person's own conversation with one of their agents, in the My agents dialog. */
export function PrivateChat({
  orgId,
  user,
  agent,
  consent,
}: {
  orgId: string;
  user: User;
  agent: Agent;
  consent: Consent;
}) {
  const { t, i18n } = useTranslation();
  const cache = useQueryClient();
  const { name } = agent;
  const queryKey = [...agentChatKey(orgId), user.id, "private", agent.id];
  const waiting = (turns?: Turn[]) => turns?.some((turn) => turn.status === "pending");
  const chat = useQuery({
    queryKey,
    queryFn: () => agentChatApi(orgId).history(agent.id),
    gcTime: 0,
    refetchInterval: (query) => pollWhile(waiting(query.state.data)),
  });
  // A retry of unchanged text reuses its id, so a lost answer never starts a second request.
  const [saved, setDraft] = useState<{ text: string; id?: string }>({ text: "" });
  // The history may hold it already, when only the answer to sending it was lost.
  const draft = chat.data?.some(({ id }) => id === saved.id) ? { text: "" } : saved;
  const limit = useTextLimit(4000);
  const send = useMutation({
    meta: { silent: true },
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      agentChatApi(orgId).ask(id, text, { kind: "private", agentId: agent.id }),
    onSuccess: (turn) => {
      setDraft({ text: "" });
      cache.setQueryData<Turn[]>(queryKey, (turns = []) => [...turns.filter(({ id }) => id !== turn.id), turn]);
    },
    onSettled: () => {
      void cache.invalidateQueries({ queryKey });
    },
  });
  useUnsavedInDialog(!!draft.text.trim());

  const allowed = consent.has(agent.id);
  const turns = chat.data;
  const last = turns?.at(-1);
  const list = useRef<HTMLElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const ready = allowed && !!turns;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new turn or its answer is what moves the list
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [last?.id, last?.status, allowed]);
  useEffect(() => {
    if (ready) box.current?.focus();
  }, [ready]);

  const clock = dateFormat(i18n.language, { dateStyle: "short", timeStyle: "short" });
  const label = t("agentChat.messageTo", { name });
  const failed = send.isError && send.variables.id === draft.id;
  return (
    <>
      <DialogBody ref={list} style={{ overflowWrap: "anywhere" }}>
        {chat.isError && <ErrorState error={chat.error} onRetry={chat.refetch} />}
        {chat.isPending && <LoadingList count={3} />}
        {turns && (
          <div role="log" aria-label={t("agentChat.privateChat")}>
            {allowed && !turns.length && <EmptyState size="inline">{t("agentChat.emptyChat", { name })}</EmptyState>}
            {turns.map((turn) => {
              const row = {
                time: <time dateTime={turn.createdAt}>{clock.format(new Date(turn.createdAt))}</time>,
                meta: formatFullDate(i18n.language, turn.createdAt),
              };
              return (
                <Fragment key={turn.id}>
                  <Message {...row} own avatar={<Avatar name={user.name} imageUrl={user.image} />} author={user.name}>
                    <MessageText>{turn.text}</MessageText>
                  </Message>
                  {turn.status === "done" && (
                    <Message {...row} agent avatar={<Avatar name={name} kind="agent" />} author={name}>
                      <MessageText>{turn.reply}</MessageText>
                    </Message>
                  )}
                  {turn.status === "pending" && (
                    <p role="status" className="small muted">
                      {t("agentChat.working")}
                    </p>
                  )}
                  {turn.status === "failed" && (
                    <Notice
                      tone="danger"
                      icon="alert"
                      action={
                        turn === last &&
                        allowed && (
                          <Button size="sm" onClick={() => setDraft({ text: turn.text })}>
                            {t("agentChat.reuse")}
                          </Button>
                        )
                      }
                    >
                      {t("agentChat.privateFailed", { name })}
                    </Notice>
                  )}
                </Fragment>
              );
            })}
          </div>
        )}
        {turns && !allowed && <PrivateTerms />}
      </DialogBody>
      {turns && (
        <DialogFooter>
          {allowed ? (
            <div className="team-chat__dock">
              <Locked when={send.isPending}>
                <Composer
                  textareaRef={box}
                  label={label}
                  placeholder={label}
                  sendLabel={t("channel.send")}
                  value={draft.text}
                  onChange={(text) => setDraft({ text })}
                  sendBlocked={waiting(turns) || overLimit(draft.text, limit)}
                  notice={
                    failed
                      ? askErrorText(t, send.error)
                      : limitShown(draft.text, limit) && <LimitLine value={draft.text} limit={limit} />
                  }
                  onSend={(text) => {
                    const id = draft.id ?? crypto.randomUUID();
                    setDraft({ text: draft.text, id });
                    send.mutate({ id, text });
                  }}
                />
              </Locked>
            </div>
          ) : (
            <Button variant="primary" onClick={() => consent.give(agent.id)}>
              {t("agentChat.allowChat")}
            </Button>
          )}
        </DialogFooter>
      )}
    </>
  );
}
