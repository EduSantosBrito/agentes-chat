import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { line, serveTeam, team } from "../../test/fakes/team-chat";
import { ENG_ID, ORG_ID, screen, storyI18n } from "../app";
import { dialogOpen, press } from "../plays";

const poster = { id: "poster", name: "Market posters.pdf", size: 2_364_824 };
const sheet = {
  id: "sheet",
  name: "market-stalls-november-vendor-confirmations-and-delivery-windows.xlsx",
  size: 8034,
};
const messages = [
  { ...line(1, ""), attachment: poster },
  { ...line(2, "The print shop confirmed delivery on Friday.", "u-walter"), agentName: "Lumi" },
  { ...line(3, "", "u-walter"), attachment: sheet },
];
const files = [
  { ...line(4, ""), channelId: ENG_ID, name: "Booth dimensions.csv", size: 2096 },
  { ...line(3, ""), ...sheet },
  { ...line(1, ""), ...poster },
];

const meta = {
  title: "Web/Chat/Team files",
  tags: ["long-text"],
  parameters: {
    covers: { route: "/org/$orgId", files: ["pages/team-chat/Conversation.tsx", "pages/team-chat/Files.tsx"] },
  },
  beforeEach: () =>
    serveTeam({
      messages,
      handle: (url) =>
        url.pathname === `/api/app/organizations/${ORG_ID}/files`
          ? Response.json({ files, hasMore: false })
          : undefined,
    }),
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}`;
const state = (workspace: FakeState) => {
  if (workspace.me) workspace.me.organizations = [team];
  return workspace;
};

export const Attachments: StoryObj = screen(path, { state });

export const ConfirmUpload: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    const picker = within(document.body).getByLabelText(t("channel.attach"));
    await userEvent.upload(picker, new File(["name,quantity\nSign,8"], "Second print run.csv"));
    await dialogOpen(t("teamChat.sendFile", { channel: "general" }));
  },
});

export const Drive: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    const menu = within(document.body).queryByRole("button", { name: t("shell.openNav") });
    if (menu) await userEvent.click(menu);
    await press(t("drive.title"));
    const list = within(await dialogOpen(t("drive.title")));
    await expect(await list.findByText(sheet.name)).toBeVisible();
  },
});
