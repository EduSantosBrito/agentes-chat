import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { DeskData } from "@/pages/team-chat/assistants/api";
import { serveTeam, team } from "../../test/fakes/team-chat";
import { ENG_ID, GENERAL_ID, NOW, ORG_ID, screen, storyI18n } from "../app";
import { dialogOpen, press } from "../plays";

const meta = {
  title: "Web/Chat/Assistants",
  parameters: {
    covers: {
      route: "/org/$orgId",
      files: [
        "pages/team-chat/Assistants.tsx",
        "pages/team-chat/assistants/Forms.tsx",
        "pages/team-chat/assistants/RunDetails.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const manual = {
  id: "editor",
  name: "Lou",
  instructions: "Write a short update in plain language.",
  memory: "Our customers use the mobile app.",
  provider: "manual",
} as const;
const local = { ...manual, id: "planner", name: "Release planning and quality checks", provider: "ollama" } as const;
const request = {
  id: "one",
  agentId: manual.id,
  agentName: manual.name,
  provider: manual.provider,
  channelId: GENERAL_ID,
  createdAt: NOW.toISOString(),
  prompt: "Draft a note about the new checkout.",
  input: `${manual.instructions}\n\n${manual.memory}\n\nDraft a note about the new checkout.`,
  status: "pending",
  output: null,
} as const;
const data: DeskData = {
  agents: [manual, local],
  runs: [
    request,
    {
      ...request,
      id: "two",
      agentId: local.id,
      agentName: local.name,
      provider: local.provider,
      prompt: "Prepare the release checklist.",
      input: `${local.instructions}\n\n${local.memory}\n\nPrepare the release checklist.`,
    },
    {
      ...request,
      id: "three",
      channelId: ENG_ID,
      prompt: "Explain the delay.",
      input: `${manual.instructions}\n\n${manual.memory}\n\nExplain the delay.`,
      status: "review",
      output: "The mobile release needs one more round of testing. We’ll share the new release date on Friday.",
    },
  ],
  routines: [
    { id: "daily", agentId: local.id, channelId: GENERAL_ID, prompt: "Prepare the release checklist.", utcHour: 14 },
  ],
};

function desk(play?: (i18n: ReturnType<typeof storyI18n>) => Promise<void>, fixture = data): StoryObj {
  return {
    beforeEach: () =>
      serveTeam({
        handle: (url) =>
          url.pathname === `/api/app/organizations/${ORG_ID}/assistants` ? Response.json(fixture) : undefined,
      }),
    ...screen(`/org/${ORG_ID}`, {
      state(state) {
        if (state.me) state.me.organizations = [team];
        return state;
      },
      play: async (context) => {
        const i18n = storyI18n(context);
        const { t } = i18n;
        const menu = within(document.body).queryByRole("button", { name: t("shell.openNav") });
        if (menu) await userEvent.click(menu);
        await press(t("assistantDesk.title"));
        const dialog = within(await dialogOpen(t("assistantDesk.title")));
        const name = fixture.agents.length ? t("assistantDesk.newRequest") : t("shell.createAgent");
        await expect(await dialog.findByRole("button", { name })).toBeVisible();
        await play?.(i18n);
      },
    }),
  };
}

export const FirstAgent: StoryObj = desk(undefined, { agents: [], runs: [], routines: [] });
export const Requests: StoryObj = desk();
export const EditAgent: StoryObj = desk(async ({ t }) => {
  await press(t("assistantDesk.profiles"));
  await press(/Lou/);
  await expect(await within(document.body).findByLabelText(t("agentPage.tabs.memory"))).toBeVisible();
});
export const NewRequest: StoryObj = desk(async ({ t }) => {
  await press(t("assistantDesk.newRequest"));
  await expect(await within(document.body).findByLabelText(t("assistantDesk.notes"))).toBeVisible();
});
export const ManualReply: StoryObj = desk(async ({ t }) => {
  await press(/Draft a note/);
  await expect(await within(document.body).findByLabelText(t("assistantDesk.result"))).toBeVisible();
});
export const LocalRunner: StoryObj = desk(async ({ t }) => {
  await press(/Prepare the release/);
  await expect(await within(document.body).findByLabelText(t("assistantDesk.command"))).toBeVisible();
});
export const Review: StoryObj = desk(async ({ t }) => {
  await press(/Explain the delay/);
  const name = t("assistantDesk.publish", { channel: "engineering" });
  await expect(await within(document.body).findByRole("button", { name })).toBeVisible();
});
export const DailyRoutine: StoryObj = desk(async ({ t }) => {
  await press(t("shell.routines"));
  await press(t("assistantDesk.newRoutine"));
  await expect(await within(document.body).findByLabelText(t("assistantDesk.hour"))).toBeVisible();
});
