import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup } from "@testing-library/react";
import { callsAgent } from "@/pages/team-chat/agent-chat/api";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { agentTeam, line, serveTeam, team } from "./fakes/team-chat";
import { renderApp, screen } from "./render";

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  localStorage.clear();
});

test.each([
  ["on", agentTeam],
  ["off", team],
])("with agent chat %s, each reply says whether a member approved it or only asked for it", async (_, org) => {
  const state = seedState();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [org];
  restore = serveTeam({
    messages: [
      { ...line(1, "Reviewed by hand", "u-walter"), agentName: "Ana" },
      { ...line(2, "Answered alone", "u-walter"), agentName: "Ana", automatic: true },
    ],
  });
  await renderApp(`/org/${ORG_ID}`, { api: createFakeApi(state) });

  const message = async (text: string) => (await screen().findByText(text)).closest(".ac-msg")?.textContent;
  expect(await message("Reviewed by hand")).toContain("Ana · aprovado por Walter");
  expect(await message("Answered alone")).toContain("Ana · a pedido de Walter");
});

test.each(["@aná", " @ANÁ, when?", "@aná\nhello", "@aná hello".normalize("NFD")])("%j calls @aná", (text) => {
  expect(callsAgent(text, "aná")).toBe(true);
});

test.each(["hello @aná", "@anábela hello", "@aná-maria hello", "@aná_2 hello", "@aná+hello", "@ana hello"])(
  "%j does not call @aná",
  (text) => {
    expect(callsAgent(text, "aná")).toBe(false);
  },
);
