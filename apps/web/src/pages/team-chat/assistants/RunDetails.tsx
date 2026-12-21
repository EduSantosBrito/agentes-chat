import { formatFullDate } from "@agenteschat/client/lib/format";
import {
  Button,
  Disclosure,
  Field,
  FormActions,
  Input,
  overLimit,
  Stack,
  Textarea,
  useUnsavedInDialog,
} from "@agenteschat/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopied } from "@/components/invite/copied";
import { useTextLimit } from "@/hooks/useTextLimit";
import type { TeamChannel } from "../api";
import type { Handoff, Run } from "./api";
import type { Desk } from "./desk";
import { Confirm } from "./Forms";

type RunProps = { desk: Desk; run: Run };

function CopyField({
  label,
  action,
  text,
  multiline,
}: {
  label: string;
  action: string;
  text: string;
  multiline?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopied();
  return (
    <Field
      label={label}
      labelAside={
        <Button variant="ghost" size="sm" wrap icon={copied ? "check" : "copy"} onClick={() => copy(action, text)}>
          {copied ? t("common.copied") : action}
        </Button>
      }
    >
      {multiline ? (
        <Textarea readOnly rows={4} value={text} onFocus={(event) => event.target.select()} />
      ) : (
        <Input autoComplete="off" spellCheck={false} readOnly value={text} onFocus={(event) => event.target.select()} />
      )}
    </Field>
  );
}

function Runner({ desk, run, origin }: RunProps & { origin: string }) {
  const { t } = useTranslation();
  const [ticket, setTicket] = useState<Handoff | "expired" | null>(null);
  useEffect(() => {
    if (run.status === "running") setTicket(null);
  }, [run.status]);
  useEffect(() => {
    if (!ticket || ticket === "expired") return;
    const timer = setTimeout(() => setTicket("expired"), Date.parse(ticket.expiresAt) - Date.now());
    return () => clearTimeout(timer);
  }, [ticket]);
  return (
    <Stack>
      <strong>{t(`assistantDesk.${run.provider}`)}</strong>
      <span>{t(run.provider === "ollama" ? "assistantDesk.ollamaHelp" : "assistantDesk.forwardHelp")}</span>
      <span>{t("assistantDesk.localHelp")}</span>
      <CopyField
        label={t("assistantDesk.command")}
        action={t("assistantDesk.copyCommand")}
        text={`bun apps/worker/scripts/runner.ts ${origin}`}
      />
      {ticket && ticket !== "expired" && run.status === "pending" && (
        <CopyField
          key={ticket.expiresAt}
          label={t("assistantDesk.code")}
          action={t("assistantDesk.copyCode")}
          text={ticket.code}
        />
      )}
      {ticket === "expired" && <span role="status">{t("assistantDesk.expired")}</span>}
      <span className="small muted">{t("assistantDesk.codeHelp")}</span>
      <Button
        wrap
        variant={ticket || run.status === "running" ? "default" : "primary"}
        loading={desk.pending === "handoff"}
        onClick={() =>
          desk.submit("handoff", async () => {
            setTicket(null);
            setTicket(await desk.api.handoff(run.id));
          })
        }
      >
        {t(ticket || run.status === "running" ? "assistantDesk.replace" : "assistantDesk.generate")}
      </Button>
    </Stack>
  );
}

function ManualReply({ desk, run }: RunProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const limit = useTextLimit(4000);
  const text = value.trim();
  const valid = !!text && !overLimit(text, limit);
  useUnsavedInDialog(!!text);
  return (
    <Stack
      as="form"
      gap="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid)
          desk.submit("save", async () => {
            await desk.api.result(run.id, text);
          });
      }}
    >
      <span>{t("assistantDesk.manualHelp")}</span>
      <Field label={t("assistantDesk.result")} example={t("assistantDesk.account")}>
        <Textarea required limit={limit} value={value} onChange={(e) => setValue(e.target.value)} />
      </Field>
      <FormActions>
        <Button type="submit" variant="primary" disabled={!valid} loading={desk.pending === "save"}>
          {t("assistantDesk.saveResult")}
        </Button>
      </FormActions>
    </Stack>
  );
}

export function RunDetails({ desk, run, channel }: RunProps & { channel?: TeamChannel }) {
  const { t, i18n } = useTranslation();
  const pending = run.status === "pending" || run.status === "running";
  const origin = window.location.origin;
  const local =
    run.provider !== "manual" && /^(https:\/\/[a-zA-Z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?$/.test(origin);
  const input = (
    <CopyField multiline label={t("assistantDesk.input")} action={t("assistantDesk.copyPrompt")} text={run.input} />
  );
  return (
    <>
      <Stack gap={1}>
        <strong>
          {run.agentName} · {channel ? `#${channel.name}` : t("channel.notFound")}
        </strong>
        <span className="small muted">{formatFullDate(i18n.language, run.createdAt)}</span>
        <span role="status">{t(`assistantDesk.${run.status}`)}</span>
      </Stack>
      {pending ? input : <Disclosure summary={t("assistantDesk.input")}>{input}</Disclosure>}
      {pending &&
        (local ? (
          <>
            <Runner desk={desk} run={run} origin={origin} />
            <Disclosure summary={t("assistantDesk.manual")}>
              <ManualReply desk={desk} run={run} />
            </Disclosure>
          </>
        ) : (
          <ManualReply desk={desk} run={run} />
        ))}
      {run.output && <span style={{ whiteSpace: "pre-wrap" }}>{run.output}</span>}
      {run.status === "review" && run.output && channel && (
        <Stack>
          <span className="small muted">{t("assistantDesk.checkReply")}</span>
          <Button
            wrap
            variant="primary"
            loading={desk.pending === "publish"}
            onClick={() =>
              desk.submit("publish", async () => {
                await desk.api.publish(run.id);
              })
            }
          >
            {t("assistantDesk.publish", { channel: channel.name })}
          </Button>
        </Stack>
      )}
      {(pending || run.status === "review") && (
        <Confirm
          label={t("assistantDesk.cancelRequest")}
          question={t("assistantDesk.cancelConfirm")}
          pending={desk.pending === "cancel"}
          accept={() =>
            desk.submit("cancel", async () => {
              await desk.api.cancel(run.id);
            })
          }
        />
      )}
    </>
  );
}
