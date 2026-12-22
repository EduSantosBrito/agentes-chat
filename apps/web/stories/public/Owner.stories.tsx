import { OWNER_CLAIM_INVALID } from "@agenteschat/client/lib/guards";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { screen } from "../app";
import { out } from "../onboarding/setup";

const meta = {
  title: "Web/Public/Server owner link",
  parameters: { covers: { route: "/owner" } },
} satisfies Meta;
export default meta;

const page = () => within(document.body);

/** The installer's link carries its secret in the fragment, which the page reads once as it opens. */
const withClaim = () => window.history.replaceState(window.history.state, "", `#claim=${"c".repeat(32)}`);

/** The owner account's form: name, email and a password. */
export const CreateOwner: StoryObj = screen("/owner", { state: out(), prepare: withClaim });

export const JoinTeam: StoryObj = screen("/owner", {
  state: out(),
  prepare: () => window.history.replaceState(window.history.state, "", `#invite=${"i".repeat(32)}`),
});

export const Filled: StoryObj = screen("/owner", {
  state: out(),
  prepare: withClaim,
  play: async () => {
    await userEvent.type(await page().findByLabelText("Your name", {}, { timeout: 5000 }), "Walter");
    await userEvent.type(page().getByLabelText("Email"), "walter@example.com");
    await userEvent.type(page().getByLabelText("Create a password"), "short");
    await expect(page().getByRole("button", { name: /Create the owner account/ })).toBeDisabled();
  },
});

/** The email or the link was refused, never saying which: the form stays for another try. */
export const RefusedClaim: StoryObj = screen("/owner", {
  state: out(),
  auth: { claim: { ok: false, status: 401, code: OWNER_CLAIM_INVALID, message: "" } },
  prepare: withClaim,
  play: async () => {
    await userEvent.type(await page().findByLabelText("Your name", {}, { timeout: 5000 }), "Walter");
    await userEvent.type(page().getByLabelText("Email"), "walter@example.com");
    await userEvent.type(page().getByLabelText("Create a password"), "a long example password");
    await userEvent.click(page().getByRole("button", { name: /Create the owner account/ }));
    await expect(await page().findByRole("alert")).toHaveTextContent("Check the owner email address and link");
  },
});

/** Opened with no secret in the link. */
export const NoLink: StoryObj = { ...screen("/owner", { state: out() }), tags: ["long-text"] };
