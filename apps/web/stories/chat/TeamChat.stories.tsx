import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { line, serveTeam, team } from "../../test/fakes/team-chat";
import { ENG_ID, NOW, ORG_ID, screen, storyI18n } from "../app";
import { dialogOpen, press } from "../plays";

const meta = {
  title: "Web/Chat/Team chat",
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: ["pages/team-chat/TeamChat.tsx", "pages/team-chat/Dialogs.tsx"],
      desktop: ["pages/team-chat/TeamChat.tsx#TeamChat"],
    },
  },
  beforeEach: () =>
    serveTeam({
      messages: [
        line(1, "The print shop can make the posters by Friday. Which sizes should I order?"),
        line(2, "Two large ones for the entrance and four small ones for the tables.", "u-walter"),
        line(3, "Great, I’ll send them the final artwork today."),
      ],
      post: () =>
        Response.json(
          {
            url: "https://example.com/owner#invite=private-invitation-token",
            expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
          },
          { status: 201 },
        ),
    }),
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}`;
const owner = (state: FakeState) => {
  if (state.me) state.me.organizations = [team];
  return state;
};

export const Messages: StoryObj = screen(path, { state: owner });

export const Windows: StoryObj = screen(path, {
  state: owner,
  desktop: { platform: "windows" },
  play: async (context) => {
    const { t } = storyI18n(context);
    const page = within(document.body);
    for (const name of [t("shell.titleBar.minimize"), t("shell.titleBar.maximize"), t("common.close")]) {
      await expect(await page.findByRole("button", { name })).toBeVisible();
    }
  },
});

export const EmptyAsMember: StoryObj = screen(`${path}/c/${ENG_ID}`, {
  state: (state) => {
    if (state.me) state.me.organizations = [{ ...team, role: "member" }];
    state.members = state.members.map((member) => ({ ...member, role: member.role === "owner" ? "member" : "owner" }));
    return state;
  },
});

export const CreateChannel: StoryObj = screen(path, {
  state: owner,
  play: async (context) => {
    const { t } = storyI18n(context);
    const menu = within(document.body).queryByRole("button", { name: t("shell.openNav") });
    if (menu) await userEvent.click(menu);
    await press(t("newChannel.open"));
    await dialogOpen(t("newChannel.title"));
  },
});

export const PrivateLink: StoryObj = screen(path, {
  state: owner,
  play: async (context) => {
    const { t } = storyI18n(context);
    await press(t("members.inviteTitle"));
    await dialogOpen(t("members.inviteTitle"));
    const page = within(document.body);
    await userEvent.type(page.getByLabelText(t("auth.email")), "lu@example.com");
    await press(t("publicLink.createDay"));
    await expect(await page.findByLabelText(t("members.link.title"))).toBeVisible();
  },
});
