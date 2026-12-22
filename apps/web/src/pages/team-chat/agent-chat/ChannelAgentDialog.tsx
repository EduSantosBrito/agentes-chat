import { errorText } from "@agenteschat/client/lib/errors";
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  EmptyState,
  Field,
  FormActions,
  Input,
  Locked,
  Row,
  Select,
  SettingRow,
  Stack,
  Switch,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import type { TeamChannel } from "../api";
import { type Agent, assistantApi, assistantsKey } from "../assistants/api";
import { Confirm } from "../assistants/Forms";
import { agentChatApi, agentChatKey, type ChannelAgent, handleOf, isHandle, type useChannelAgent } from "./api";
import { Facts } from "./Terms";

type Link = { agentId: string; handle: string; follow: boolean };

export function ChannelAgentDialog({
  orgId,
  channel,
  owner,
  assistant,
  close,
  openAgents,
}: {
  orgId: string;
  channel: TeamChannel;
  owner: boolean;
  assistant: ReturnType<typeof useChannelAgent>;
  close: () => void;
  openAgents: () => void;
}) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [changing, setChanging] = useState(false);
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (link: Link | null) =>
      link ? agentChatApi(orgId).link(channel.id, link) : agentChatApi(orgId).unlink(channel.id),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: agentChatKey(orgId) });
      close();
    },
    onError: () => cache.invalidateQueries({ queryKey: agentChatKey(orgId) }),
  });
  const state = assistant.data;
  const agent = state?.agent;
  const names = { handle: agent?.handle, channel: channel.name };
  return (
    <Dialog open title={t("agentChat.channelAgent")} subtitle={`#${channel.name}`} onOpenChange={close}>
      <Locked when={save.isPending}>
        <DialogBody style={{ overflowWrap: "anywhere" }}>
          {!state && assistant.isError && <ErrorState error={assistant.error} onRetry={assistant.refetch} />}
          {!state && !assistant.isError && <LoadingList count={2} />}
          {state && agent && !changing && (
            <>
              <strong>@{agent.handle}</strong>
              <Facts
                items={[
                  ["at", t("agentChat.howTo", names)],
                  ["message", t(agent.follow ? "agentChat.sendsRecent" : "agentChat.sendsMention")],
                  ["lock", t("agentChat.memoryOut")],
                  ["wallet", state.connected ? t("agentChat.connected") : t("agentChat.notConnected", names)],
                ]}
              />
              {owner && (
                <>
                  <Row>
                    <Button onClick={() => setChanging(true)}>{t("agentChat.change")}</Button>
                  </Row>
                  <Confirm
                    label={t("agentChat.remove")}
                    question={t("agentChat.removeConfirm", names)}
                    pending={save.isPending}
                    accept={() => save.mutate(null)}
                  />
                </>
              )}
            </>
          )}
          {state && !agent && !owner && <EmptyState size="inline">{t("agentChat.none")}</EmptyState>}
          {state && owner && (!agent || changing) && (
            <Publish
              orgId={orgId}
              channel={channel}
              linked={agent ?? undefined}
              pending={save.isPending}
              save={save.mutate}
              openAgents={openAgents}
            />
          )}
          {save.error && <Alert>{errorText(t, save.error)}</Alert>}
        </DialogBody>
      </Locked>
    </Dialog>
  );
}

type PublishProps = {
  orgId: string;
  channel: TeamChannel;
  linked?: ChannelAgent;
  pending: boolean;
  save: (link: Link) => void;
  openAgents: () => void;
};

function Publish(props: PublishProps) {
  const { t } = useTranslation();
  const { orgId, openAgents } = props;
  const desk = useQuery({ queryKey: assistantsKey(orgId), queryFn: assistantApi(orgId).load, gcTime: 0 });
  if (!desk.data)
    return desk.isError ? <ErrorState error={desk.error} onRetry={desk.refetch} /> : <LoadingList count={2} />;
  const { agents } = desk.data;
  if (!agents.length)
    return (
      <EmptyState
        size="panel"
        icon="agent"
        actions={
          <Button variant="primary" onClick={openAgents}>
            {t("assistantDesk.title")}
          </Button>
        }
      >
        {t("agentChat.needAgent")}
      </EmptyState>
    );
  return <PublishForm {...props} agents={agents} />;
}

function PublishForm({ channel, linked, pending, save, agents }: PublishProps & { agents: Agent[] }) {
  const { t } = useTranslation();
  const [agentId, setAgentId] = useState(linked ? linked.agentId : agents[0]?.id);
  const [typed, setTyped] = useState(linked?.handle);
  const [follow, setFollow] = useState(linked?.follow ?? false);
  // Never another agent in its place: saving publishes this one's instructions.
  const agent = agents.find((item) => item.id === agentId);
  const value = typed ?? handleOf(agent?.name ?? "");
  const handle = value.trim().replace(/^@/, "").normalize();
  const valid = isHandle(handle);
  return (
    <Stack
      as="form"
      gap="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (agent && valid && !pending) save({ agentId: agent.id, handle, follow });
      }}
    >
      <Field label={t("agentChat.agent")}>
        <Select
          wrap
          value={agent?.id ?? ""}
          onValueChange={(id) => {
            setAgentId(id);
            setTyped(undefined);
          }}
          options={agents.map(({ id, name }) => ({ value: id, label: name }))}
        />
      </Field>
      <Field label={t("agentChat.handle")} example={t("agentChat.handleHelp")}>
        <Input
          required
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          invalid={!!handle && !valid}
          onChange={(event) => setTyped(event.target.value)}
        />
      </Field>
      <SettingRow title={t("agentChat.follow")} status={t("agentChat.followHelp")}>
        <Switch checked={follow} onCheckedChange={setFollow} />
      </SettingRow>
      {agent ? (
        <Alert tone="neutral" iconTone="warn">
          {t("agentChat.shares", { agent: agent.name })}
        </Alert>
      ) : (
        <Alert>{t("agentChat.changed")}</Alert>
      )}
      <FormActions>
        <Button type="submit" variant="primary" wrap disabled={!agent || !valid} loading={pending}>
          {t("agentChat.publish", { channel: channel.name })}
        </Button>
      </FormActions>
    </Stack>
  );
}
