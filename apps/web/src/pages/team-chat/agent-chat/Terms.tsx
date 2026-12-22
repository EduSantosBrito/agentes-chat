import { Button, Dialog, DialogBody, DialogFooter, Icon, type IconName, Stack } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import type { TeamChannel } from "../api";
import type { ChannelAgent } from "./api";

export function Facts({ items }: { items: [icon: IconName, text: string][] }) {
  return (
    <Stack as="ul">
      {items.map(([icon, text]) => (
        <li key={icon} className="ac-iconline">
          <Icon name={icon} size={16} />
          <span>{text}</span>
        </li>
      ))}
    </Stack>
  );
}

export function PrivateTerms() {
  const { t } = useTranslation();
  return (
    <>
      <Facts
        items={[
          ["message", t("agentChat.privateSends")],
          ["computer", t("agentChat.machine")],
          ["wallet", t("agentChat.cost")],
        ]}
      />
      <span className="small muted">{t("agentChat.privateAskAgain")}</span>
    </>
  );
}

/** Closing the confirmation keeps the owner's draft. */
export function AskChannelAgent({
  agent,
  channel,
  close,
  accept,
}: {
  agent: ChannelAgent;
  channel: TeamChannel;
  close: () => void;
  accept: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open size="sm" title={t("agentChat.allowTitle", { handle: agent.handle })} onOpenChange={close}>
      <DialogBody>
        <Facts
          items={[
            ["audienceEveryone", t("agentChat.publicReply", { channel: channel.name })],
            ["message", t(agent.follow ? "agentChat.sendsRecent" : "agentChat.sendsMention")],
            ["lock", t("agentChat.memoryOut")],
            ["computer", t("agentChat.machine")],
            ["wallet", t("agentChat.cost")],
          ]}
        />
        <span className="small muted">{t("agentChat.askAgain")}</span>
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={accept}>
          {t("agentChat.allowSend")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
