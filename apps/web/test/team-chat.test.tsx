import { afterEach, expect, test } from "bun:test";
import { ApiError } from "@agenteschat/client";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createBetterAuthClient } from "@/auth/better-auth";
import { createFakeApi, ENG_ID, GENERAL_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { createFakeAuth } from "./fake-auth";
import { line, serveTeam, team } from "./fakes/team-chat";
import { renderApp, screen, settle } from "./render";

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

const workspace = () => {
  const state = seedState();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [team];
  return state;
};
const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(6);
};
const type = (target: HTMLElement, value: string) => act(async () => fireEvent.change(target, { target: { value } }));
const button = (name: string | RegExp) => screen().getByRole("button", { name });
const composer = (channel = "general") => screen().getByLabelText(`Mensagem para #${channel}`);
const root = `/api/app/organizations/${ORG_ID}`;

test("a newly created team opens general immediately and the owner can issue a private link", async () => {
  const state = workspace();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [];
  const api = createFakeApi(state);
  api.orgs.create = async () => {
    if (!state.me) throw new Error("Missing session");
    state.me = { ...state.me, organizations: [team] };
    return { organization: team, generalChannelId: GENERAL_ID, me: state.me };
  };
  const url = "https://example.com/owner#invite=private-invitation-token";
  restore = serveTeam({
    post: (path, body) => {
      if (path === `${root}/invitations` && JSON.parse(body).email === "lu@example.com")
        return Response.json({ url, expiresAt: NOW.toISOString() }, { status: 201 });
      return new Response(null, { status: 400 });
    },
  });
  const { router } = await renderApp("/onboarding", { api });
  await click(button(/^Continuar/));
  await click(button(/^Continuar/));
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}`);
  expect(composer()).toBeTruthy();
  await click(button("Convidar pessoas"));
  await type(screen().getByLabelText("E-mail"), "lu@example.com");
  await click(button("Criar link por 24 h"));
  expect(screen().getByLabelText("Link de convite").getAttribute("value")).toBe(url);
});

test("a private invitation leaves the address and accepts only its email, then lands in chat as a member", async () => {
  const token = "private-invitation-token";
  window.history.replaceState(null, "", `/owner#invite=${token}`);
  const state = seedState({ me: null });
  const joined = workspace().me;
  restore = serveTeam({
    post: (path, body) => {
      const input = JSON.parse(body);
      if (path !== "/api/auth/invite-claim" || input.email !== "lu@example.com" || input.token !== token || !joined)
        return Response.json({}, { status: 401 });
      state.me = { ...joined, organizations: [{ ...team, role: "member" }] };
      return Response.json({}, { status: 201 });
    },
  });
  const { router } = await renderApp("/owner", {
    api: createFakeApi(state),
    auth: createBetterAuthClient(),
    strict: true,
  });
  expect(window.location.hash).toBe("");
  await type(screen().getByLabelText("Seu nome"), "Lu Rio");
  await type(screen().getByLabelText("E-mail"), "outra@example.com");
  await type(screen().getByLabelText("Crie uma senha"), "a long example password");
  await click(button(/^Criar conta/));
  expect(screen().getByRole("alert").textContent).toContain("Confira o e-mail");
  await type(screen().getByLabelText("E-mail"), "lu@example.com");
  await click(button(/^Criar conta/));
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}`);
  expect(composer()).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Convidar pessoas" })).toBeNull();
});

test("history stays contiguous across a live burst, even after loading older messages", async () => {
  const messages = Array.from({ length: 51 }, (_, i) => line(i + 1, `Note ${i + 1}`));
  restore = serveTeam({ messages });
  const state = workspace();
  const { sockets } = await renderApp("/", { api: createFakeApi(state) });
  const live = sockets.last();
  expect(new URL(live.url).pathname).toBe(`${root}/live`);
  expect(screen().queryByText("Note 1")).toBeNull();
  await click(button("Carregar mensagens anteriores"));
  expect(screen().getByText("Note 1")).toBeTruthy();
  messages.push(line(52, "Between reads"));
  await act(async () => live.open());
  await settle();
  expect(screen().getByText("Between reads")).toBeTruthy();
  messages.push(...Array.from({ length: 53 }, (_, i) => line(i + 53, `Burst ${i + 1}`)));
  await act(async () => live.onmessage?.({ data: "messages" }));
  await settle();
  const log = within(screen().getByRole("log"));
  expect(log.getAllByText(/^(Note |Between reads|Burst )/).map((el) => el.textContent)).toEqual(
    messages.map((m) => m.text),
  );
  state.members = state.members.map((member) => ({ ...member, name: "Lu Rio" }));
  await act(async () => live.onmessage?.({ data: "refresh" }));
  await settle();
  expect(log.getAllByText("Lu Rio").length).toBeGreaterThan(0);

  await act(async () => live.drop());
  messages.push(line(106, "While offline"));
  await waitFor(() => expect(sockets.last()).not.toBe(live));
  await act(async () => sockets.last().open());
  await settle();
  expect(log.getByText("While offline")).toBeTruthy();
});

test("a dropped socket with an expired session returns to sign-in and clears the conversation", async () => {
  const state = workspace();
  const api = createFakeApi(state);
  restore = serveTeam({ messages: [line(1, "Private note")] });
  const { sockets, router } = await renderApp("/", { api });
  expect(screen().getByText("Private note")).toBeTruthy();
  state.me = null;
  api.orgs.members = async () => {
    throw new ApiError(401, "unauthorized", "Sign in to continue");
  };
  await act(async () => sockets.last().drop());
  await settle(6);
  expect(router.state.location.pathname).toBe("/login");
  expect(screen().queryByText("Private note")).toBeNull();
});

test("a channel switch keeps the draft, a retry reuses the message id, and signing out leaves the workspace", async () => {
  const state = workspace();
  const channels = [{ id: GENERAL_ID, name: "general" }];
  const messages = [line(1, "Notes in general")];
  const sends: string[] = [];
  restore = serveTeam({
    channels,
    messages,
    post: (path, body) => {
      if (path === `${root}/channels`) {
        const channel = { id: ENG_ID, name: JSON.parse(body).name };
        channels.push(channel);
        return Response.json({ channel }, { status: 201 });
      }
      if (path !== `${root}/channels/${ENG_ID}/messages`) return new Response(null, { status: 404 });
      const { id, text } = JSON.parse(body);
      sends.push(id);
      if (sends.length === 1) return new Response(null, { status: 503 });
      const message = { ...line(2, text, "u-walter"), id, channelId: ENG_ID };
      messages.push(message);
      return Response.json({ message }, { status: 201 });
    },
  });
  const { auth } = createFakeAuth({
    onSignOut: () => {
      state.me = null;
    },
  });
  const { router } = await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(state), auth });
  await type(composer(), "Draft in general");
  await click(button("Criar canal"));
  const dialog = within(screen().getByRole("dialog"));
  await type(dialog.getByLabelText("Nome"), " Ações_2027 ");
  await click(dialog.getByRole("button", { name: "Criar canal" }));
  expect(screen().queryByText("Notes in general")).toBeNull();
  await type(composer("ações_2027"), "Hello team");
  await click(button("Enviar"));
  expect(screen().getByDisplayValue("Hello team")).toBeTruthy();
  await click(button("Enviar"));
  expect(screen().getByText("Hello team")).toBeTruthy();
  expect(sends).toHaveLength(2);
  expect(sends[0]).toMatch(/^[a-f\d-]{36}$/);
  expect(sends[1]).toBe(sends[0]);
  await click(screen().getByRole("link", { name: "general" }));
  expect(screen().getByDisplayValue("Draft in general")).toBeTruthy();
  await click(button("Sair"));
  expect(router.state.location.pathname).toBe("/login");
});
