import { formatWallTime } from "@agenteschat/client/lib/format";
import {
  Button,
  Disclosure,
  EmptyState,
  Field,
  FormActions,
  Input,
  LimitLine,
  overLimit,
  Row,
  Select,
  Stack,
  Textarea,
  useUnsavedInDialog,
} from "@agenteschat/ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTextLimit } from "@/hooks/useTextLimit";
import type { TeamChannel } from "../api";
import { type Agent, type DeskData, providers } from "./api";
import type { Desk } from "./desk";

export function Confirm({
  label,
  question,
  pending,
  accept,
}: {
  label: string;
  question: string;
  pending: boolean;
  accept: () => void;
}) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <Row>
        <Button variant="quiet" onClick={() => setAsking(true)}>
          {label}
        </Button>
      </Row>
    );
  return (
    <Stack gap={2}>
      <span role="alert">{question}</span>
      <FormActions>
        <Button autoFocus onClick={() => setAsking(false)}>
          {t("common.cancel")}
        </Button>
        <Button variant="danger" loading={pending} onClick={accept}>
          {label}
        </Button>
      </FormActions>
    </Stack>
  );
}

export function Profile({ desk, agent }: { desk: Desk; agent?: Agent }) {
  const { t } = useTranslation();
  const [name, setName] = useState(agent?.name ?? "");
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [memory, setMemory] = useState(agent?.memory ?? "");
  const [provider, setProvider] = useState<Agent["provider"]>(agent?.provider ?? "manual");
  const nameLimit = useTextLimit(60);
  const limit = useTextLimit(2000);
  const valid =
    name.trim() &&
    instructions.trim() &&
    !overLimit(name, nameLimit) &&
    !overLimit(instructions, limit) &&
    !overLimit(memory, limit);
  useUnsavedInDialog(
    name !== (agent?.name ?? "") ||
      instructions !== (agent?.instructions ?? "") ||
      memory !== (agent?.memory ?? "") ||
      provider !== (agent?.provider ?? "manual"),
  );
  return (
    <>
      <Stack
        as="form"
        gap="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          desk.submit("save", async () => {
            const saved = await desk.api.save(agent?.id, {
              name: name.trim(),
              instructions: instructions.trim(),
              memory: memory.trim(),
              provider,
            });
            return agent ? { kind: "profiles" } : { kind: "request", agentId: saved.agent.id };
          });
        }}
      >
        <Field label={t("agent.nameLabel")}>
          <Input
            autoFocus
            autoComplete="off"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            invalid={overLimit(name, nameLimit)}
          />
          <LimitLine limit={nameLimit} value={name} />
        </Field>
        <Field label={t("agent.instructions")}>
          <Textarea
            required
            rows={3}
            value={instructions}
            limit={limit}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </Field>
        <Field label={t("agentPage.tabs.memory")} example={t("assistantDesk.memoryHint")}>
          <Textarea rows={2} value={memory} limit={limit} onChange={(e) => setMemory(e.target.value)} />
        </Field>
        <Field label={t("assistantDesk.method")} example={t("assistantDesk.account")}>
          <Select
            wrap
            value={provider}
            onValueChange={setProvider}
            options={providers.map((value) => ({
              value,
              label: t(`assistantDesk.${value}`),
              description:
                value === "manual"
                  ? undefined
                  : t(value === "ollama" ? "assistantDesk.ollamaHelp" : "assistantDesk.forwardHelp"),
            }))}
          />
        </Field>
        <FormActions>
          <Button type="submit" variant="primary" disabled={!valid} loading={desk.pending === "save"}>
            {agent ? t("agent.saveChanges") : t("shell.createAgent")}
          </Button>
        </FormActions>
      </Stack>
      {agent && (
        <Confirm
          label={t("contextMenu.deleteAgent")}
          question={t("assistantDesk.deleteProfile", { name: agent.name })}
          pending={desk.pending === "delete"}
          accept={() =>
            desk.submit("delete", async () => {
              await desk.api.remove(agent.id);
              return { kind: "inbox" };
            })
          }
        />
      )}
    </>
  );
}

export function RequestForm({
  desk,
  agents,
  channel,
  daily,
  initialAgent,
}: {
  desk: Desk;
  agents: Agent[];
  channel: TeamChannel;
  daily: boolean;
  initialAgent?: string;
}) {
  const { t, i18n } = useTranslation();
  const [agentId, setAgentId] = useState(initialAgent ?? agents[0]?.id ?? "");
  const [question, setQuestion] = useState("");
  const [notes, setNotes] = useState("");
  const [hour, setHour] = useState("9");
  const last = useRef<{ id: string; agentId: string; prompt: string } | null>(null);
  const limit = useTextLimit(3000);
  const prompt = [question.trim(), notes.trim()].filter(Boolean).join("\n\n");
  const valid = question.trim() && agents.some((agent) => agent.id === agentId) && !overLimit(prompt, limit);
  useUnsavedInDialog(!!prompt);
  return (
    <Stack
      as="form"
      gap="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        desk.submit("save", async () => {
          const task = { agentId, channelId: channel.id, prompt };
          if (daily) {
            await desk.api.schedule({ ...task, utcHour: Number(hour) });
            return { kind: "routines" };
          }
          const previous = last.current;
          const id = previous?.agentId === agentId && previous.prompt === prompt ? previous.id : crypto.randomUUID();
          last.current = { id, agentId, prompt };
          const { run } = await desk.api.prepare({ ...task, id });
          return { kind: "run", id: run.id };
        });
      }}
    >
      <Field label={t("routines.agentFilter")}>
        <Select
          wrap
          value={agentId}
          onValueChange={setAgentId}
          options={agents.map(({ id, name, provider }) => ({
            value: id,
            label: `${name} · ${t(`assistantDesk.${provider}`)}`,
          }))}
        />
      </Field>
      <Field label={t("assistantDesk.prompt")} example={t("assistantDesk.notesHint")}>
        <Textarea autoFocus required rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} />
      </Field>
      {!daily && (
        <Field label={t("assistantDesk.notes")}>
          <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      )}
      <LimitLine value={prompt} limit={limit} />
      {daily && (
        <Field label={t("assistantDesk.hour")} example={t("assistantDesk.routineHelp")}>
          <Select
            value={hour}
            onValueChange={setHour}
            options={Array.from({ length: 24 }, (_, n) => ({
              value: String(n),
              label: formatWallTime(i18n.language, `${n}:00`),
            }))}
          />
        </Field>
      )}
      <span className="small muted">{t("assistantDesk.destination", { channel: channel.name })}</span>
      <FormActions>
        <Button type="submit" variant="primary" disabled={!valid} loading={desk.pending === "save"}>
          {daily ? t("assistantDesk.createRoutine") : t("assistantDesk.createRequest")}
        </Button>
      </FormActions>
    </Stack>
  );
}

export function Routines({
  desk,
  data,
  destination,
}: {
  desk: Desk;
  data: DeskData;
  destination: (id: string) => TeamChannel | undefined;
}) {
  const { t, i18n } = useTranslation();
  return (
    <>
      <p>{t("assistantDesk.routineHelp")}</p>
      <Row justify="end">
        <Button icon="plus" variant="primary" onClick={() => desk.go({ kind: "schedule" })}>
          {t("assistantDesk.newRoutine")}
        </Button>
      </Row>
      {!data.routines.length && <EmptyState size="inline">{t("assistantDesk.noRoutines")}</EmptyState>}
      {data.routines.map((routine) => {
        const { id, prompt, utcHour } = routine;
        const agent = data.agents.find((a) => a.id === routine.agentId);
        const channel = destination(routine.channelId);
        const time = formatWallTime(i18n.language, `${utcHour}:00`);
        return (
          <Disclosure
            key={id}
            summary={`${agent?.name ?? t("common.gone")} · ${channel ? `#${channel.name}` : t("channel.notFound")}`}
            meta={t("assistantDesk.routineTime", { time })}
          >
            <Stack>
              <span style={{ whiteSpace: "pre-wrap" }}>{prompt}</span>
              <Confirm
                label={t("routines.deleteConfirm")}
                question={t("routines.deleteBody")}
                pending={desk.pending === "delete"}
                accept={() =>
                  desk.submit("delete", async () => {
                    await desk.api.unschedule(id);
                  })
                }
              />
            </Stack>
          </Disclosure>
        );
      })}
    </>
  );
}
