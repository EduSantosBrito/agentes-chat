import { ApiError, type Member } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatFullDate } from "@agenteschat/client/lib/format";
import { isEmail } from "@agenteschat/client/lib/text";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Locked } from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopied } from "@/components/invite/copied";
import { channelsKey, teamApi } from "./api";

type DialogProps = { orgId: string; close: () => void };

export function NewChannel({ orgId, close }: DialogProps) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const navigate = useNavigate();
  const [value, setValue] = useState("");
  const name = value.trim().normalize().toLowerCase();
  const valid = name.length <= 60 && /^[\p{L}\p{N}_-]+$/u.test(name);
  const create = useMutation({
    meta: { silent: true },
    mutationFn: () => teamApi.create(orgId, name),
    onSuccess: () => cache.invalidateQueries({ queryKey: channelsKey(orgId) }),
  });
  const problem =
    create.error instanceof ApiError && create.error.status === 409
      ? t("newChannel.nameTaken", { name })
      : create.error && errorText(t, create.error);
  return (
    <Dialog open size="sm" title={t("newChannel.title")} onOpenChange={close}>
      <form
        style={{ display: "contents" }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || create.isPending) return;
          create.mutate(undefined, {
            onSuccess: ({ channel }) => {
              close();
              void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: channel.id } });
            },
          });
        }}
      >
        <Locked when={create.isPending}>
          <DialogBody>
            <Field label={t("newChannel.name")} example={t("teamChat.channelName")} error={problem}>
              <Input
                autoFocus
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t("newChannel.namePlaceholder")}
                value={value}
                invalid={(!!name && !valid) || !!problem}
                onChange={(e) => {
                  setValue(e.target.value);
                  create.reset();
                }}
              />
            </Field>
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!valid} loading={create.isPending}>
            {t("newChannel.open")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export function InviteGuest({ orgId, members, close }: DialogProps & { members: Member[] }) {
  const { t, i18n } = useTranslation();
  const [value, setValue] = useState("");
  const email = value.trim().toLowerCase();
  const [copied, copy] = useCopied();
  const invite = useMutation({
    meta: { silent: true },
    gcTime: 0,
    mutationFn: () => teamApi.invite(orgId, email),
  });
  const problem =
    invite.error instanceof ApiError && invite.error.status === 409
      ? members.some((member) => member.email.toLowerCase() === email)
        ? t("members.batch.already_member", { email })
        : t("invite.fullTitlePersonal")
      : invite.error && errorText(t, invite.error);
  const link = invite.data;
  return (
    <Dialog open size="sm" title={t("members.inviteTitle")} onOpenChange={close} description={t("teamChat.inviteHelp")}>
      {link ? (
        <>
          <DialogBody>
            <p role="status">
              {t("members.invitations.newLinkNoEmail", {
                email,
                date: formatFullDate(i18n.language, link.expiresAt),
              })}
            </p>
            <Input readOnly value={link.url} aria-label={t("members.link.title")} onFocus={(e) => e.target.select()} />
          </DialogBody>
          <DialogFooter>
            <Button onClick={close}>{t("common.close")}</Button>
            <Button variant="primary" icon={copied ? "check" : "copy"} onClick={() => copy(email, link.url)}>
              {copied ? t("common.copied") : t("members.copyLink")}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <form
          style={{ display: "contents" }}
          onSubmit={(event) => {
            event.preventDefault();
            if (isEmail(email) && !invite.isPending) invite.mutate();
          }}
        >
          <Locked when={invite.isPending}>
            <DialogBody>
              <Field label={t("auth.email")} error={problem}>
                <Input
                  autoFocus
                  type="email"
                  autoComplete="off"
                  placeholder={t("auth.flow.emailPlaceholder")}
                  value={value}
                  onChange={(e) => {
                    setValue(e.target.value);
                    invite.reset();
                  }}
                />
              </Field>
            </DialogBody>
          </Locked>
          <DialogFooter>
            <Button onClick={close}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!isEmail(email)} loading={invite.isPending}>
              {t("publicLink.createDay")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}
