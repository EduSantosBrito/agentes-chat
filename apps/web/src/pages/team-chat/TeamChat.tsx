import { type Me, type OrgSummary, useApi } from "@agenteschat/client";
import { Avatar, Button, EmptyState, Icon } from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { Link, useMatch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingConversation, LoadingList } from "@/components/Loading";
import { NAV_ID, NavScrim, useNavDrawer } from "@/components/NavDrawer";
import { OrgMark } from "@/components/ProfilePhoto";
import { useSignOut } from "@/hooks/useSignOut";
import { useServerLocale } from "@/i18n";
import { inDesktopApp } from "@/lib/desktop";
import { followKeyboard } from "@/lib/keyboard-viewport";
import { usePageTitle } from "@/lib/page-title";
import { Assistants } from "./Assistants";
import { type Consent, useChannelAgent } from "./agent-chat/api";
import { ChannelAgentDialog } from "./agent-chat/ChannelAgentDialog";
import { channelsKey, teamApi, teamKey, useTeamLive } from "./api";
import { Compute } from "./Compute";
import { Conversation, TeamComposer } from "./Conversation";
import { InviteGuest, NewChannel } from "./Dialogs";
import { Documents } from "./Documents";
import { Drive } from "./Files";
import "./team-chat.css";

export function TeamChat({ org, me, generalChannelId }: { org: OrgSummary; me: Me; generalChannelId: string }) {
  const { t } = useTranslation();
  const api = useApi();
  const nav = useNavDrawer();
  const leave = useSignOut();
  const [dialog, setDialog] = useState<"invite" | "channel" | "drive" | "docs" | "agents" | "boat" | "agent" | null>(
    null,
  );
  const close = () => setDialog(null);
  const channelRoute = useMatch({ from: "/org/$orgId/c/$channelId", shouldThrow: false });
  const selected = channelRoute?.params.channelId ?? generalChannelId;
  const channels = useQuery({ queryKey: channelsKey(org.id), queryFn: () => teamApi.channels(org.id) });
  const members = useQuery({ queryKey: [...teamKey(org.id), "members"], queryFn: () => api.orgs.members(org.id) });
  const channel = channels.data?.find((item) => item.id === selected);
  const agentChat = !!org.teamChat?.agentChat;
  const assistant = useChannelAgent(org.id, me.user.id, selected, agentChat && !!channel);
  const [allowed, setAllowed] = useState<string[]>([]);
  const mine = (id: string) => `${me.user.id}/${id}`;
  const consent: Consent = {
    has: (id) => allowed.includes(mine(id)),
    give: (id) => setAllowed((all) => [...all, mine(id)]),
  };
  const reconnecting = useTeamLive(org.id);
  useServerLocale(me.user);
  usePageTitle([channel && `#${channel.name}`, org.name]);
  useEffect(followKeyboard, []);

  return (
    <>
      {inDesktopApp() && <div className="titlebar" data-tauri-drag-region="deep" />}
      <div className="shell team-chat">
        <NavScrim />
        <aside className="sidebar" aria-label={org.name} {...nav?.navProps}>
          <div className="sidebar__scroll">
            <div className="team-chat__row">
              <OrgMark logo={org.logo} />
              <strong>{org.name}</strong>
            </div>
            <nav className="sidebar__group" aria-label={t("teamChat.workspace")}>
              <Button
                variant="ghost"
                className="sidebar__item"
                icon="agent"
                disabled={!channel}
                onClick={() => setDialog("agents")}
              >
                {t("assistantDesk.title")}
              </Button>
              <Button variant="ghost" className="sidebar__item" icon="drive" onClick={() => setDialog("drive")}>
                {t("drive.title")}
              </Button>
              <Button variant="ghost" className="sidebar__item" icon="book" onClick={() => setDialog("docs")}>
                {t("teamChat.documents")}
              </Button>
              {org.teamChat?.boat && (
                <Button variant="ghost" className="sidebar__item" icon="computer" onClick={() => setDialog("boat")}>
                  {t("teamChat.compute")}
                </Button>
              )}
            </nav>
            <nav className="sidebar__group" aria-label={t("shell.channels")}>
              <div className="team-chat__row">
                <h2 className="sidebar__label">{t("shell.channels")}</h2>
                <Button
                  icon="plus"
                  variant="ghost"
                  size="sm"
                  aria-label={t("newChannel.open")}
                  onClick={() => setDialog("channel")}
                />
              </div>
              {channels.isPending && <LoadingList avatar={false} count={2} />}
              {channels.data?.map(({ id, name }) => (
                <Link
                  key={id}
                  className="sidebar__item"
                  to="/org/$orgId/c/$channelId"
                  params={{ orgId: org.id, channelId: id }}
                  data-status={id === selected ? "active" : undefined}
                  aria-current={id === selected ? "page" : undefined}
                >
                  <Icon name="channel" className="sidebar__channel-icon" size={18} />
                  <span>{name}</span>
                </Link>
              ))}
            </nav>
            <section className="sidebar__group" aria-label={t("shell.members")}>
              <h2 className="sidebar__label">{t("shell.members")}</h2>
              {members.isPending && <LoadingList count={2} />}
              {members.isError && <ErrorState error={members.error} onRetry={members.refetch} />}
              {members.data?.map((member) => (
                <div key={member.userId} className="team-chat__row">
                  <Avatar name={member.name} imageUrl={member.image} size="sm" />
                  <span>{member.name}</span>
                  {member.role === "owner" && <span className="small muted">{t("roles.owner")}</span>}
                </div>
              ))}
            </section>
            {org.teamChat?.sourceUrl && (
              <a className="sidebar__item" href={org.teamChat.sourceUrl} target="_blank" rel="noopener noreferrer">
                <Icon name="code" size={16} />
                {t("teamChat.source")}
              </a>
            )}
          </div>
          <div className="team-chat__row">
            <Avatar name={me.user.name} imageUrl={me.user.image} />
            <strong>{me.user.name}</strong>
            <Button size="sm" variant="ghost" loading={leave.pending} onClick={leave.signOut}>
              {t("auth.signOut")}
            </Button>
          </div>
        </aside>
        <div className="shell__work">
          <div className="shell__pages">
            <main className="shell__main shell__main--chat">
              <header className="channel__header">
                {nav?.compact && (
                  <Button
                    variant="ghost"
                    icon="menu"
                    aria-label={t("shell.openNav")}
                    aria-controls={NAV_ID}
                    aria-expanded={nav.open}
                    onClick={nav.toggle}
                  />
                )}
                <h1 className="channel__title">{channel ? `#${channel.name}` : org.name}</h1>
                {channel && agentChat && (org.role === "owner" || assistant.data?.agent) && (
                  <Button icon="agent" aria-label={t("agentChat.channelAgent")} onClick={() => setDialog("agent")}>
                    {!nav?.compact && t("agentChat.channelAgent")}
                  </Button>
                )}
                {org.role === "owner" && (
                  <Button icon="personAdd" aria-label={t("members.inviteTitle")} onClick={() => setDialog("invite")}>
                    {!nav?.compact && t("members.inviteTitle")}
                  </Button>
                )}
              </header>
              {reconnecting && (
                <div className="team-chat__center" role="status">
                  {t("channel.reconnecting")}
                </div>
              )}
              {channels.isError && <ErrorState error={channels.error} onRetry={channels.refetch} />}
              {channels.isPending && <LoadingConversation />}
              {channels.isSuccess && !channel && <EmptyState icon="channel">{t("channel.notFound")}</EmptyState>}
              {channel && (
                <>
                  <Conversation
                    key={channel.id}
                    orgId={org.id}
                    channel={channel}
                    members={members.data ?? []}
                    userId={me.user.id}
                    latest={assistant.data?.latest ?? undefined}
                  />
                  <TeamComposer
                    orgId={org.id}
                    channel={channel}
                    userId={me.user.id}
                    assistant={assistant}
                    consent={consent}
                  />
                </>
              )}
            </main>
          </div>
        </div>
      </div>
      {dialog === "agents" && channel && (
        <Assistants
          orgId={org.id}
          channel={channel}
          close={close}
          agentChat={agentChat ? { connected: !!assistant.data?.connected, user: me.user, consent } : undefined}
        />
      )}
      {dialog === "agent" && channel && (
        <ChannelAgentDialog
          key={channel.id}
          orgId={org.id}
          channel={channel}
          owner={org.role === "owner"}
          assistant={assistant}
          close={close}
          openAgents={() => setDialog("agents")}
        />
      )}
      {dialog === "drive" && <Drive orgId={org.id} close={close} />}
      {dialog === "docs" && <Documents orgId={org.id} close={close} />}
      {dialog === "boat" && org.teamChat?.boat && <Compute orgId={org.id} network={org.teamChat.boat} close={close} />}
      {dialog === "channel" && <NewChannel orgId={org.id} close={close} />}
      {dialog === "invite" && <InviteGuest orgId={org.id} members={members.data ?? []} close={close} />}
    </>
  );
}
