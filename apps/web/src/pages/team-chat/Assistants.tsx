import type { User } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { clockAt } from "@agenteschat/client/lib/format";
import { excerpt } from "@agenteschat/client/lib/text";
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  Disclosure,
  EmptyState,
  Fill,
  Icon,
  ListRow,
  Locked,
  Row,
  Stack,
} from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import type { Consent } from "./agent-chat/api";
import { PrivateChat } from "./agent-chat/PrivateChat";
import { channelsKey, type TeamChannel, teamApi } from "./api";
import { assistantsKey, type DeskData, type Run } from "./assistants/api";
import { type Desk, useDesk, type View } from "./assistants/desk";
import { Profile, RequestForm, Routines } from "./assistants/Forms";
import { RunDetails } from "./assistants/RunDetails";

/** Present when agent chat is on. Only the workspace owner receives `connected: true`. */
type AgentChat = { connected: boolean; user: User; consent: Consent };
type Props = { orgId: string; channel: TeamChannel; close: () => void; agentChat?: AgentChat };

export function Assistants(props: Props) {
  return <DeskDialog key={`${props.orgId}/${props.channel.id}`} {...props} />;
}

function DeskDialog({ orgId, channel, close, agentChat }: Props) {
  const { t } = useTranslation();
  const desk = useDesk(orgId);
  const { view } = desk;
  const query = useQuery({ queryKey: assistantsKey(orgId), queryFn: desk.api.load, gcTime: 0 });
  const channels = useQuery({ queryKey: channelsKey(orgId), queryFn: () => teamApi.channels(orgId) });
  const destination = (id: string) => (channel.id === id ? channel : channels.data?.find((item) => item.id === id));
  const back: View =
    view.kind === "schedule"
      ? { kind: "routines" }
      : (view.kind === "profile" || view.kind === "chat") && query.data?.agents.length
        ? { kind: "profiles" }
        : { kind: "inbox" };
  const talking = view.kind === "chat" ? query.data?.agents.find((agent) => agent.id === view.agentId) : undefined;
  const headings = {
    chat: talking?.name,
    inbox: undefined,
    profiles: t("assistantDesk.profiles"),
    profile: view.kind === "profile" && view.id ? t("contextMenu.editAgent") : t("shell.createAgent"),
    request: t("assistantDesk.newRequest"),
    routines: t("shell.routines"),
    schedule: t("assistantDesk.newRoutine"),
    run: t("assistantDesk.prompt"),
  };
  return (
    <Dialog
      open
      title={t("assistantDesk.title")}
      subtitle={headings[view.kind]}
      description={
        view.kind === "chat"
          ? t("agentChat.chatPrivacy")
          : t(agentChat ? "agentChat.deskPrivacy" : "assistantDesk.privacy")
      }
      onOpenChange={close}
      actions={
        view.kind !== "inbox" && (
          <Button size="sm" variant="ghost" icon="chevronLeft" disabled={!!desk.pending} onClick={() => desk.go(back)}>
            {t("common.back")}
          </Button>
        )
      }
    >
      {talking && agentChat ? (
        <PrivateChat key={talking.id} orgId={orgId} user={agentChat.user} agent={talking} consent={agentChat.consent} />
      ) : (
        <Locked when={!!desk.pending}>
          <DialogBody key={view.kind} style={{ overflowWrap: "anywhere" }}>
            {query.isPending && <LoadingList count={3} />}
            {query.isError && <ErrorState error={query.error} onRetry={query.refetch} />}
            {query.data && (
              <Page
                desk={desk}
                data={query.data}
                channel={channel}
                destination={destination}
                chats={!!agentChat?.connected}
              />
            )}
            {desk.error && <Alert>{errorText(t, desk.error)}</Alert>}
          </DialogBody>
        </Locked>
      )}
    </Dialog>
  );
}

function Page({
  desk,
  data,
  channel,
  destination,
  chats,
}: {
  desk: Desk;
  data: DeskData;
  channel: TeamChannel;
  destination: (id: string) => TeamChannel | undefined;
  chats: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { view, go } = desk;
  const { agents, runs } = data;
  const create = (
    <Button variant="primary" icon="plus" onClick={() => go({ kind: "profile" })}>
      {t("shell.createAgent")}
    </Button>
  );
  if (view.kind === "profile") {
    const agent = agents.find((a) => a.id === view.id);
    if (view.id && !agent) return <Alert>{t("common.gone")}</Alert>;
    return <Profile desk={desk} agent={agent} />;
  }
  if (view.kind === "chat") return <Alert>{t("common.gone")}</Alert>;
  if (!agents.length)
    return (
      <EmptyState size="panel" icon="agent" actions={create}>
        {t("assistantDesk.start")}
      </EmptyState>
    );
  if (view.kind === "profiles")
    return (
      <>
        <Row justify="end">{create}</Row>
        <Stack gap={1}>
          {agents.map((agent) => (
            <Row key={agent.id} gap={2}>
              <Fill>
                <ListRow
                  title={agent.name}
                  meta={t(`assistantDesk.${agent.provider}`)}
                  trailing={<Icon name="chevronRight" />}
                  onClick={() => go({ kind: "profile", id: agent.id })}
                />
              </Fill>
              {chats && (
                <Button
                  size="sm"
                  icon="message"
                  aria-label={t("agentChat.chatWith", { name: agent.name })}
                  onClick={() => go({ kind: "chat", agentId: agent.id })}
                >
                  {t("agentChat.chat")}
                </Button>
              )}
            </Row>
          ))}
        </Stack>
      </>
    );
  if (view.kind === "schedule" || view.kind === "request")
    return (
      <RequestForm
        desk={desk}
        agents={agents}
        channel={channel}
        daily={view.kind === "schedule"}
        initialAgent={view.kind === "request" ? view.agentId : undefined}
      />
    );
  if (view.kind === "routines") return <Routines desk={desk} data={data} destination={destination} />;
  if (view.kind === "run") {
    const run = runs.find((r) => r.id === view.id);
    return run ? (
      <RunDetails desk={desk} run={run} channel={destination(run.channelId)} />
    ) : (
      <Alert>{t("common.gone")}</Alert>
    );
  }
  const rows = (items: Run[]) => (
    <Stack gap={1}>
      {items.map((run) => {
        const target = destination(run.channelId);
        const where = target ? `#${target.name}` : t("channel.notFound");
        return (
          <ListRow
            key={run.id}
            title={excerpt(run.prompt, 100, 1) || t("assistantDesk.prompt")}
            meta={`${t(`assistantDesk.${run.status}`)} · ${run.agentName} · ${where} · ${clockAt(i18n.language, run.createdAt)}`}
            trailing={<Icon name="chevronRight" />}
            onClick={() => go({ kind: "run", id: run.id })}
          />
        );
      })}
    </Stack>
  );
  const closed = (run: Run) => run.status === "published" || run.status === "cancelled";
  const history = runs.filter(closed);
  const only = agents.length === 1 ? agents[0] : undefined;
  return (
    <>
      <Row wrap gap={2}>
        <Button variant="primary" icon="plus" onClick={() => go({ kind: "request" })}>
          {t("assistantDesk.newRequest")}
        </Button>
        {chats && (
          <Button icon="message" onClick={() => go(only ? { kind: "chat", agentId: only.id } : { kind: "profiles" })}>
            {t("agentChat.privateChat")}
          </Button>
        )}
        <Button onClick={() => go({ kind: "profiles" })}>{t("assistantDesk.profiles")}</Button>
        <Button onClick={() => go({ kind: "routines" })}>{t("shell.routines")}</Button>
      </Row>
      {runs.length === 0 && <EmptyState size="inline">{t("assistantDesk.empty")}</EmptyState>}
      {history.length < runs.length && rows(runs.filter((run) => !closed(run)))}
      {history.length > 0 && <Disclosure summary={t("assistantDesk.history")}>{rows(history)}</Disclosure>}
    </>
  );
}
