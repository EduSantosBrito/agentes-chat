import { createRequester, enc, NetworkError, parseResponse } from "@agenteschat/client";
import { errorCode, errorText } from "@agenteschat/client/lib/errors";
import { fileIcon, formatBytes } from "@agenteschat/client/lib/files";
import { dateFormat } from "@agenteschat/client/lib/format";
import { Alert, Button, Dialog, DialogBody, DialogFooter, EmptyState, Icon } from "@agenteschat/ui";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useToast } from "@/lib/toast";
import { channelsKey, messagesKey, type TeamChannel, type TeamMessage, teamApi, teamKey } from "./api";
import "./files.css";

type Attachment = NonNullable<TeamMessage["attachment"]>;
type Entry = Attachment & Pick<TeamMessage, "channelId" | "seq" | "createdAt">;
type Page = { files: Entry[]; hasMore: boolean };
type Draft = { orgId: string; channelId: string; id: string; file: File };

const MAX_MB = 10;
const request = createRequester();
const workspace = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
const filesKey = (orgId: string) => [...teamKey(orgId), "files"];

async function postFile({ orgId, channelId, id, file }: Draft, signal: AbortSignal) {
  const query = new URLSearchParams({ name: file.name, id });
  const response = await fetch(`${workspace(orgId)}/channels/${enc(channelId)}/files?${query}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: file,
    signal,
  }).catch((error) => {
    throw new NetworkError(error);
  });
  return parseResponse<{ message: TeamMessage }>(response);
}

// A file is a message of its own. Confirm its destination without sending or clearing the text in the box.
export function useAttachment(orgId: string, channel: TeamChannel) {
  const { t } = useTranslation();
  const toast = useToast();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const onFiles = (files: File[]) => {
    const [file] = files;
    if (!file || files.length !== 1) return toast.show(t("teamChat.singleFile"), "error");
    if (!file.size) return toast.show(t("teamChat.emptyFile"), "error");
    if (file.size > MAX_MB * 1024 * 1024)
      return toast.show(t("files.tooLarge", { name: file.name, max: MAX_MB }), "error");
    const draft = { orgId, channelId: channel.id, file, id: crypto.randomUUID() };
    setDrafts((all) => (all.some((item) => item.channelId === channel.id) ? all : [...all, draft]));
  };
  // Keep the pending request or retry with its channel, including across browser back/forward.
  const dialog = drafts.map((draft) => (
    <FileUpload
      key={draft.id}
      draft={draft}
      channel={channel}
      remove={() => setDrafts((all) => all.filter((item) => item !== draft))}
    />
  ));
  return { onFiles, dialog };
}

function FileUpload({ draft, channel, remove }: { draft: Draft; channel: TeamChannel; remove: () => void }) {
  const { t, i18n } = useTranslation();
  const cache = useQueryClient();
  const pending = useRef<AbortController | null>(null);
  const upload = useMutation({
    meta: { silent: true },
    gcTime: 0,
    networkMode: "always",
    mutationFn: (signal: AbortSignal) => postFile(draft, signal),
    onSuccess: () => {
      remove();
      void cache.invalidateQueries({ queryKey: messagesKey(draft.orgId, draft.channelId) });
      void cache.invalidateQueries({ queryKey: filesKey(draft.orgId) });
    },
    onSettled: () => {
      pending.current = null;
    },
  });
  if (channel.id !== draft.channelId) return null;
  const error = upload.error;
  const code = errorCode(error);
  const problem =
    code === "file.invalid"
      ? t("teamChat.fileName")
      : code === "file.limit"
        ? t("onboarding.import.files.left.storage_full")
        : error && errorText(t, error, i18n.language, { maxMb: MAX_MB });
  const close = () => {
    pending.current?.abort();
    remove();
  };
  const submit = () => {
    if (pending.current) return;
    pending.current = new AbortController();
    upload.mutate(pending.current.signal);
  };
  return (
    <Dialog open size="sm" title={t("teamChat.sendFile", { channel: channel.name })} onOpenChange={close}>
      <DialogBody>
        <div className="team-file-preview">
          <FileLabel file={draft.file} />
        </div>
        {problem && <Alert>{problem}</Alert>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        {code !== "file.invalid" && code !== "file.limit" && code !== "message.conflict" && (
          <Button variant="primary" loading={upload.isPending} onClick={submit}>
            {error ? t("channel.retrySend") : t("channel.send")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function FileLabel({ file, context }: { file: Pick<Attachment, "name" | "size">; context?: string }) {
  const { i18n } = useTranslation();
  return (
    <>
      <Icon name={fileIcon(file.name)} />
      <span className="team-file-label">
        <bdi>{file.name}</bdi>
        <span className="small muted">
          {[formatBytes(i18n.language, file.size), context].filter(Boolean).join(" · ")}
        </span>
      </span>
    </>
  );
}

export function Download({ orgId, file, context }: { orgId: string; file: Attachment; context?: string }) {
  const { t } = useTranslation();
  return (
    <Button asChild wrap block={!!context} variant={context ? "ghost" : "default"}>
      <a href={`${workspace(orgId)}/files/${enc(file.id)}`} download={file.name} title={t("artifacts.download")}>
        <span className="ac-visually-hidden">{t("artifacts.download")}</span>
        <FileLabel file={file} context={context} />
        <Icon name="download" />
      </a>
    </Button>
  );
}

export function Drive({ orgId, close }: { orgId: string; close: () => void }) {
  const { t, i18n } = useTranslation();
  const channels = useQuery({ queryKey: channelsKey(orgId), queryFn: () => teamApi.channels(orgId) });
  const list = useInfiniteQuery({
    queryKey: filesKey(orgId),
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      request<Page>(`${workspace(orgId)}/files`, { query: { before: pageParam || undefined } }),
    getNextPageParam: (page) => (page.hasMore ? page.files.at(-1)?.seq.toString() : undefined),
  });
  const files = list.data?.pages.flatMap((page) => page.files);
  const clock = dateFormat(i18n.language, { dateStyle: "short", timeStyle: "short" });
  return (
    <Dialog open title={t("drive.title")} onOpenChange={close}>
      <DialogBody>
        {list.isPending && <LoadingList />}
        {list.isSuccess && !files?.length && <EmptyState icon="file">{t("drive.emptyViewer")}</EmptyState>}
        {files?.map((file) => {
          const channel = channels.data?.find((item) => item.id === file.channelId);
          const when = clock.format(new Date(file.createdAt));
          return (
            <Download key={file.id} orgId={orgId} file={file} context={channel ? `#${channel.name} · ${when}` : when} />
          );
        })}
        {list.isError ? (
          <ErrorState
            error={list.error}
            onRetry={() => (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())}
          />
        ) : list.hasNextPage ? (
          <Button onClick={() => list.fetchNextPage()} loading={list.isFetchingNextPage} disabled={list.isFetching}>
            {t("drive.loadMore")}
          </Button>
        ) : null}
      </DialogBody>
    </Dialog>
  );
}
