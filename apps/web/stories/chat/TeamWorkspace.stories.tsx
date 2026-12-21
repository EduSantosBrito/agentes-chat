import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { serveTeam, team } from "../../test/fakes/team-chat";
import { ORG_ID, screen, storyI18n } from "../app";
import { dialogOpen, press } from "../plays";

const meta = {
  title: "Web/Chat/Team workspace",
  tags: ["long-text"],
  parameters: {
    covers: { route: "/org/$orgId", files: ["pages/team-chat/Compute.tsx", "pages/team-chat/Documents.tsx"] },
  },
  beforeEach: () =>
    serveTeam({
      handle(url) {
        if (url.pathname.endsWith("/documents"))
          return Response.json({
            documents: [{ title: "Agenda", body: "Decide when to open the store.", id: "agenda", revision: 1 }],
          });
        if (url.pathname.endsWith("/boat"))
          return Response.json({
            enabled: true,
            jobs: [{ id: "build", command: "uname -s", status: "succeeded", output: "Linux" }],
          });
      },
    }),
} satisfies Meta;
export default meta;
const state = (workspace: FakeState) => {
  if (workspace.me && team.teamChat)
    workspace.me.organizations = [{ ...team, teamChat: { ...team.teamChat, boat: "standard" } }];
  return workspace;
};
const path = `/org/${ORG_ID}`;
async function open(menuName: string, title: string) {
  const menu = within(document.body).queryByRole("button", { name: menuName });
  if (menu) await userEvent.click(menu);
  await press(title);
  return within(await dialogOpen(title));
}
export const Document: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    const dialog = await open(t("shell.openNav"), t("teamChat.documents"));
    await userEvent.click(await dialog.findByText("Agenda"));
    await dialog.findByDisplayValue("Decide when to open the store.");
  },
});
export const Task: StoryObj = screen(path, {
  state,
  play: async (context) => {
    const { t } = storyI18n(context);
    const dialog = await open(t("shell.openNav"), t("teamChat.compute"));
    await dialog.findByText("Linux");
  },
});
