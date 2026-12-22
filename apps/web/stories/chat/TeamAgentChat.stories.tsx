import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import {
  type AgentChatData,
  agentTeam,
  intern,
  line,
  readAgentChat,
  serveTeam,
  turn,
} from "../../test/fakes/team-chat";
import { ORG_ID, screen, storyI18n } from "../app";
import { dialogOpen, press } from "../plays";

const asked = { ...line(3, "@Estagiário, write a short notice for the shop window.", "u-walter"), id: "asked" };
const messages = [
  line(1, "The print shop needs the text by noon."),
  { ...line(2, "The store opens on Friday at nine."), agentName: intern.name, automatic: true as const },
  asked,
];
const link = { id: "link", agentId: intern.id, name: intern.name, handle: "Estagiário", follow: true };
const data: AgentChatData = {
  agents: [intern],
  general: { connected: true, agent: link, latest: turn(asked.id, asked.text) },
  turns: [
    turn("when", "When is the launch?", "It moved to May. The invitations still say April, so check them first."),
    { ...turn("draft", "Draft a new invitation."), status: "failed" },
  ],
};
const serve = (changes: Partial<AgentChatData["general"]> = {}) => {
  const served = { ...data, general: { ...data.general, ...changes } };
  return () => serveTeam({ messages, handle: (url) => readAgentChat(served, url) });
};

const meta = {
  title: "Web/Chat/Team agent chat",
  tags: ["long-text"],
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: [
        "pages/team-chat/Assistants.tsx",
        "pages/team-chat/Conversation.tsx",
        "pages/team-chat/agent-chat/ChannelAgentDialog.tsx",
        "pages/team-chat/agent-chat/PrivateChat.tsx",
        "pages/team-chat/agent-chat/Terms.tsx",
      ],
    },
  },
  beforeEach: serve(),
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}`;
const as = (role: "owner" | "member") => (workspace: FakeState) => {
  if (workspace.me) workspace.me.organizations = [{ ...agentTeam, role }];
  return workspace;
};
const state = as("owner");

export const WaitingForReply: StoryObj = screen(path, { state });

export const MemberView: StoryObj = {
  ...screen(path, { state: as("member") }),
  beforeEach: serve({ connected: false, latest: null }),
};

export const AskBeforeSending: StoryObj = {
  ...screen(path, {
    state,
    play: async (context) => {
      const { t } = storyI18n(context);
      const box = await within(document.body).findByLabelText(t("channel.composerLabel", { channel: "general" }));
      await userEvent.type(box, "@Estagiário, is the text ready?");
      await press(t("channel.send"));
      await dialogOpen(t("agentChat.allowTitle", { handle: link.handle }));
    },
  }),
  beforeEach: serve({ latest: null }),
};

export const PublishAgent: StoryObj = {
  ...screen(path, {
    state,
    play: async (context) => {
      const { t } = storyI18n(context);
      await press(t("agentChat.channelAgent"));
      const dialog = within(await dialogOpen(t("agentChat.channelAgent")));
      await dialog.findByLabelText(t("agentChat.handle"));
    },
  }),
  beforeEach: serve({ agent: null, latest: null }),
};

export const ChannelAgent: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    await press(t("agentChat.channelAgent"));
    await dialogOpen(t("agentChat.channelAgent"));
  },
});

export const PrivateChat: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    const menu = within(document.body).queryByRole("button", { name: t("shell.openNav") });
    if (menu) await userEvent.click(menu);
    await press(t("assistantDesk.title"));
    await press(t("agentChat.privateChat"));
    await press(t("agentChat.allowChat"));
    const dialog = within(await dialogOpen());
    await expect(await dialog.findByText("Draft a new invitation.")).toBeVisible();
  },
});
