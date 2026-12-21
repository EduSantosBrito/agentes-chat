import { ApiError, createRequester, enc } from "@agenteschat/client";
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
  LimitLine,
  Locked,
  overLimit,
  Stack,
  Textarea,
  useUnsavedInDialog,
} from "@agenteschat/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useTextLimit } from "@/hooks/useTextLimit";
import { teamKey } from "./api";
import { Confirm } from "./assistants/Forms";

const request = createRequester();
type Doc = { id: string; revision: number; title: string; body: string };
type Draft = { title: string; body: string; original?: Doc };

export function Documents({ orgId, close }: { orgId: string; close: () => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft | null>(null);
  const cache = useQueryClient();
  const path = `/api/app/organizations/${enc(orgId)}/documents`;
  const queryKey = [...teamKey(orgId), "documents"];
  const list = useQuery({ queryKey, queryFn: () => request<{ documents: Doc[] }>(path) });
  const docs = list.data?.documents;
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (action: Draft | { remove: Doc }) => {
      if ("remove" in action)
        return request(`${path}/${enc(action.remove.id)}`, {
          method: "DELETE",
          query: { revision: action.remove.revision },
        });
      const { original, title, body } = action;
      return original
        ? request(`${path}/${enc(original.id)}`, { method: "PUT", json: { title, body, revision: original.revision } })
        : request(path, { json: { title, body } });
    },
    onSuccess: async () => {
      setDraft(null);
      await cache.invalidateQueries({ queryKey });
    },
  });
  const edit = (original?: Doc) => {
    save.reset();
    setDraft({ original, title: original?.title ?? "", body: original?.body ?? "" });
  };
  const titleLimit = useTextLimit(100);
  const bodyLimit = { ...useTextLimit(4000), countWhitespace: true };
  const valid = draft?.title.trim() && !overLimit(draft.title, titleLimit) && !overLimit(draft.body, bodyLimit);
  return (
    <Dialog open title={t("teamChat.documents")} description={t("teamChat.shared")} onOpenChange={close}>
      <Locked when={save.isPending}>
        <DialogBody>
          {draft ? (
            <Stack
              as="form"
              gap="form"
              onSubmit={(event) => {
                event.preventDefault();
                if (valid && !save.isPending) save.mutate(draft);
              }}
            >
              <Changes draft={draft} />
              <Field label={t("teamChat.docTitle")}>
                <Input
                  autoFocus
                  required
                  value={draft.title}
                  invalid={overLimit(draft.title, titleLimit)}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
                <LimitLine limit={titleLimit} value={draft.title} />
              </Field>
              <Field label={t("teamChat.body")}>
                <Textarea
                  rows={9}
                  limit={bodyLimit}
                  value={draft.body}
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                />
              </Field>
              {save.error &&
                (save.error instanceof ApiError && save.error.code === "document.conflict" ? (
                  <>
                    <Alert>{t("teamChat.conflict")}</Alert>
                    {list.isError && <Alert>{t("common.loadFailed")}</Alert>}
                    <Button
                      loading={list.isFetching}
                      onClick={async () => {
                        const fresh = await list.refetch();
                        if (fresh.isError) return;
                        const next = fresh.data?.documents.find((d) => d.id === draft.original?.id);
                        if (next) edit(next);
                        else setDraft(null);
                      }}
                    >
                      {t("teamChat.load")}
                    </Button>
                  </>
                ) : (
                  <Alert>{errorText(t, save.error)}</Alert>
                ))}
              <FormActions>
                <Button onClick={() => setDraft(null)}>{t("common.cancel")}</Button>
                <Button type="submit" variant="primary" loading={save.isPending} disabled={!valid}>
                  {t("common.save")}
                </Button>
              </FormActions>
              {draft.original && (
                <Confirm
                  label={t("routines.delete")}
                  question={t("teamChat.deleteDoc")}
                  pending={save.isPending}
                  accept={() => {
                    if (draft.original) save.mutate({ remove: draft.original });
                  }}
                />
              )}
            </Stack>
          ) : (
            <>
              <Button icon="plus" onClick={() => edit()}>
                {t("teamChat.newDoc")}
              </Button>
              {list.isPending && <LoadingList />}
              {list.isError && <ErrorState error={list.error} onRetry={list.refetch} />}
              {docs?.length === 0 && <EmptyState icon="book">{t("teamChat.emptyDocs")}</EmptyState>}
              {docs?.map((doc) => (
                <Button block wrap key={doc.id} variant="ghost" icon="book" onClick={() => edit(doc)}>
                  {doc.title}
                </Button>
              ))}
            </>
          )}
        </DialogBody>
      </Locked>
    </Dialog>
  );
}

function Changes({ draft }: { draft: Draft }) {
  useUnsavedInDialog(draft.title !== (draft.original?.title ?? "") || draft.body !== (draft.original?.body ?? ""));
  return null;
}
