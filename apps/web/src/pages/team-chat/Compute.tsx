import { createRequester, enc } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  Field,
  Locked,
  overLimit,
  Stack,
  Textarea,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useTextLimit } from "@/hooks/useTextLimit";
import { teamKey } from "./api";

const request = createRequester();
type Job = {
  id: string;
  command: string;
  output: string;
  status: "starting" | "running" | "stopping" | "succeeded" | "failed" | "cancelled";
};
type Tasks = { enabled: boolean; jobs: Job[] };
const running = (job: Job) => job.status === "starting" || job.status === "running";
const busy = (tasks?: Tasks) => tasks?.jobs.some((job) => running(job) || job.status === "stopping");

export function Compute({ orgId, close, network }: { orgId: string; close: () => void; network: "standard" | "deny" }) {
  const { t } = useTranslation();
  const [command, setCommand] = useState("");
  const [approved, approve] = useState(false);
  const [id, identify] = useState(() => crypto.randomUUID());
  const limit = { ...useTextLimit(2000), countWhitespace: true };
  const cache = useQueryClient();
  const queryKey = [...teamKey(orgId), "boat"];
  const path = `/api/app/organizations/${enc(orgId)}/boat`;
  const tasks = useQuery({
    queryKey,
    queryFn: () => request<Tasks>(path),
    gcTime: 0,
    refetchInterval: (query) => (busy(query.state.data) ? 5000 : false),
  });
  const task = useMutation({
    meta: { silent: true },
    mutationFn: (action: { stop: string } | { id: string; command: string; confirmed: true; network?: "standard" }) =>
      "stop" in action ? request(`${path}/${enc(action.stop)}/cancel`, { json: {} }) : request(path, { json: action }),
    onSuccess: async (_, action) => {
      if (!("stop" in action)) {
        setCommand("");
        identify(crypto.randomUUID());
        approve(false);
      }
      await cache.invalidateQueries({ queryKey });
    },
    onError: () => cache.invalidateQueries({ queryKey }),
  });
  const ready = !!command.trim() && approved && !overLimit(command, limit) && !busy(tasks.data) && !task.isPending;
  return (
    <Dialog
      open
      title={t("teamChat.compute")}
      description={t(network === "standard" ? "teamChat.standardHelp" : "teamChat.computeHelp")}
      onOpenChange={close}
    >
      <Locked when={task.isPending}>
        <DialogBody>
          {tasks.isPending && <LoadingList />}
          {tasks.isError && <ErrorState error={tasks.error} onRetry={tasks.refetch} />}
          {tasks.data?.enabled && (
            <Stack gap="form">
              <Field label={t("teamChat.command")}>
                <Textarea
                  rows={3}
                  value={command}
                  spellCheck={false}
                  limit={limit}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    identify(crypto.randomUUID());
                    approve(false);
                  }}
                />
              </Field>
              <Alert tone="neutral">{t("teamChat.cost")}</Alert>
              <label htmlFor="boat-approve" className="team-chat__row">
                <Checkbox id="boat-approve" checked={approved} onCheckedChange={approve} />
                {t("teamChat.confirm")}
              </label>
              <Button
                disabled={!ready}
                loading={task.isPending}
                onClick={() => {
                  if (ready)
                    task.mutate({
                      id,
                      command,
                      confirmed: true,
                      network: network === "standard" ? "standard" : undefined,
                    });
                }}
              >
                {t("teamChat.run")}
              </Button>
            </Stack>
          )}
          {task.error && <Alert>{errorText(t, task.error)}</Alert>}
          {tasks.data?.jobs.map((job) => (
            <Stack key={job.id} gap={2}>
              <strong>{t(`teamChat.${job.status}`)}</strong>
              <code className="team-chat__output">{job.command}</code>
              {running(job) ? (
                <Button onClick={() => task.mutate({ stop: job.id })}>{t("teamChat.stop")}</Button>
              ) : (
                <code className="team-chat__output">{job.output || t("teamChat.noOutput")}</code>
              )}
            </Stack>
          ))}
        </DialogBody>
      </Locked>
    </Dialog>
  );
}
