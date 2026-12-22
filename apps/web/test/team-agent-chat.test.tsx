import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { OrgSummary } from "@agenteschat/client";
import { environmentManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakeApi, GENERAL_ID, ORG_ID, seedState } from "./fake-api";
import { type AgentChatData, agentTeam, intern, line, readAgentChat, serveTeam, team, turn } from "./fakes/team-chat";
import { pick, typeIn } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

// Query takes the test DOM for a server and would never poll: a waiting reply is read again on a timer.
environmentManager.setIsServer(() => false);

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  localStorage.clear();
});

type Write = [method: string | undefined, path: string, body: unknown];
const root = `/api/app/organizations/${ORG_ID}`;
const chatRoute = `/channels/${GENERAL_ID}/messages`;
const linkRoute = `/agent-chat/channels/${GENERAL_ID}`;
const link = { id: "link-1", agentId: intern.id, name: intern.name, handle: "Estagiário", follow: false };
const uuid = expect.stringMatching(/^[a-f\d-]{36}$/);
const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(6);
};
const button = (name: string | RegExp) => screen().getByRole("button", { name });
const press = (name: string | RegExp) => click(button(name));
const dialog = () => within(screen().getByRole("dialog"));
const composer = () => screen().getByLabelText("Mensagem para #general");
const conversation = () => within(screen().getByRole("log", { name: "Mensagens" }));
async function say(text: string, box = composer()) {
  await typeIn(box, text);
  await click(
    within(box.closest<HTMLElement>(".ac-composer") ?? document.body).getByRole("button", { name: "Enviar" }),
  );
}

/** Opens #general on a server that keeps each ordinary message and answers the other writes with `answer`. */
async function open(
  given: Partial<AgentChatData>,
  {
    org = agentTeam,
    answer = () => Response.json({ ok: true }),
  }: { org?: OrgSummary; answer?: (path: string, body: { id: string; text: string }) => Response } = {},
) {
  const state = seedState();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [org];
  const data: AgentChatData = {
    agents: [intern],
    general: { connected: true, agent: link, latest: null },
    turns: [],
    ...given,
  };
  const messages = [line(1, "Good morning")];
  const reads: string[] = [];
  const writes: Write[] = [];
  restore = serveTeam({
    messages,
    handle(url, { method = "GET", body }) {
      if (method === "GET") {
        reads.push(url.pathname);
        return readAgentChat(data, url);
      }
      const path = url.pathname.slice(root.length);
      const json = body && JSON.parse(String(body));
      writes.push([method, path, json]);
      if (path !== chatRoute) return answer(path, json);
      const message = { ...line(messages.length + 1, json.text, "u-walter"), id: json.id };
      messages.push(message);
      return Response.json({ message }, { status: 201 });
    },
  });
  const { sockets } = await renderApp(`/org/${ORG_ID}`, { api: createFakeApi(state) });
  const live = async (event: "messages" | "refresh") => {
    await act(async () => sockets.last().onmessage?.({ data: event }));
    await settle(6);
  };
  return { data, messages, reads, writes, live };
}

test("a private chat starts only after consent, retries without a second charge and shows the reply by itself", async () => {
  let down = true;
  const { data, writes } = await open(
    {},
    {
      answer: (_path, { id, text }) => {
        if (down) return new Response(null, { status: 503 });
        const asked = turn(id, text);
        data.turns = [...data.turns, asked];
        return Response.json({ turn: asked }, { status: 202 });
      },
    },
  );
  const box = () => dialog().getByLabelText("Mensagem para Estagiário");
  await press("Meus agentes");
  await press("Conversa particular");
  expect(dialog().queryByRole("textbox")).toBeNull();
  await press("Permitir e começar");
  expect(writes).toEqual([]);

  await say("When is the launch?", box());
  expect(dialog().getAllByRole("alert").length).toBeGreaterThan(0);
  down = false;
  await say("When is the launch?", box());
  const first = {
    id: uuid,
    text: "When is the launch?",
    confirmed: true,
    target: { kind: "private", agentId: intern.id },
  };
  expect(writes).toEqual([
    ["POST", "/agent-chat/turns", first],
    ["POST", "/agent-chat/turns", first],
  ]);
  expect(writes[1]).toEqual(writes[0]);
  expect(dialog().getByText("O agente está preparando uma resposta")).toBeTruthy();
  await say("Which day?", box());
  expect(writes).toHaveLength(2);

  data.turns = [turn("first", "When is the launch?", "It moved to May.")];
  await waitFor(() => expect(dialog().getByText("It moved to May.")).toBeTruthy(), { timeout: 8000 });
  await click(dialog().getByRole("button", { name: "Enviar" }));
  expect(writes.slice(2)).toEqual([["POST", "/agent-chat/turns", { ...first, text: "Which day?" }]]);
  expect(dialog().getByText("It moved to May.")).toBeTruthy();
}, 15_000);

test("a failed private reply is asked again only when the person sends it again", async () => {
  const { writes } = await open({ turns: [{ ...turn("lost", "Draft the invitation"), status: "failed" }] });
  await press("Meus agentes");
  await press("Conversa particular");
  await press("Permitir e começar");
  await press("Usar esta mensagem novamente");
  expect(dialog().getByDisplayValue("Draft the invitation")).toBeTruthy();
  expect(writes).toEqual([]);
});

test("a mention asks once per channel agent before it uses the owner's connection, then the reply joins the channel", async () => {
  const { data, messages, writes, live } = await open(
    {},
    {
      answer: (_path, { id, text }) => {
        messages.push({ ...line(messages.length + 1, text, "u-walter"), id });
        data.general = { ...data.general, latest: turn(id, text) };
        return Response.json({ turn: data.general.latest }, { status: 202 });
      },
    },
  );
  const finish = async (reply: string) => {
    const asked = data.general.latest;
    if (!asked) throw new Error("Nothing was asked");
    messages.push({ ...line(messages.length + 1, reply, "u-walter"), agentName: intern.name, automatic: true });
    data.general = { ...data.general, latest: turn(asked.id, asked.text, reply) };
    await live("messages");
    await live("refresh");
  };
  const request = (text: string, linkId: string): Write => [
    "POST",
    "/agent-chat/turns",
    { id: uuid, text, confirmed: true, target: { kind: "channel", channelId: GENERAL_ID, linkId } },
  ];

  await say("@estagiário, draft the notice");
  expect(writes).toEqual([]);
  await click(dialog().getByRole("button", { name: "Cancelar" }));
  expect(writes).toEqual([]);
  expect(screen().getByDisplayValue("@estagiário, draft the notice")).toBeTruthy();

  await press("Enviar");
  await click(dialog().getByRole("button", { name: "Permitir e enviar" }));
  expect(writes).toEqual([request("@estagiário, draft the notice", "link-1")]);
  expect(conversation().getByText("@estagiário, draft the notice")).toBeTruthy();
  await finish("The store opens on Friday.");
  expect(conversation().getByText("The store opens on Friday.")).toBeTruthy();

  await say("@Estagiário shorter");
  expect(writes.slice(1)).toEqual([request("@Estagiário shorter", "link-1")]);
  await finish("Open on Friday.");

  data.general = { ...data.general, agent: { ...link, id: "link-2", follow: true } };
  await live("refresh");
  await say("@Estagiário once more");
  expect(writes).toHaveLength(2);
  await click(dialog().getByRole("button", { name: "Permitir e enviar" }));
  expect(writes.slice(2)).toEqual([request("@Estagiário once more", "link-2")]);
});

test("a message that does not start with the agent's whole handle goes out as an ordinary message", async () => {
  const { writes } = await open({});
  const texts = ["@Estagiários, good morning", "Thanks, @Estagiário", "@Estag hello", "Estagiário is new here"];
  for (const text of texts) {
    await say(text);
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(conversation().getByText(text)).toBeTruthy();
  }
  expect(writes).toEqual(texts.map((text) => ["POST", chatRoute, { id: uuid, text }]));
});

test("a member is told that only the owner gets replies, sends a mention as an ordinary message and reads the replies", async () => {
  const { messages, writes, live } = await open(
    { general: { connected: false, agent: { ...link, agentId: undefined, follow: true }, latest: null } },
    { org: { ...agentTeam, role: "member" } },
  );
  expect(screen().getByText(/Lê as mensagens recentes/)).toBeTruthy();
  expect(
    screen().getByText(/Só o proprietário da área de trabalho pode receber respostas de @Estagiário/),
  ).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Mencionar @Estagiário" })).toBeNull();
  await say("@Estagiário are you there?");
  expect(screen().queryByRole("dialog")).toBeNull();
  expect(writes).toEqual([["POST", chatRoute, { id: uuid, text: "@Estagiário are you there?" }]]);
  expect(conversation().getByText("@Estagiário are you there?")).toBeTruthy();

  messages.push({
    ...line(messages.length + 1, "The store opens on Friday."),
    agentName: intern.name,
    automatic: true,
  });
  await live("messages");
  expect(conversation().getByText("The store opens on Friday.")).toBeTruthy();

  await press("Meus agentes");
  expect(dialog().getByRole("button", { name: "Novo pedido" })).toBeTruthy();
  expect(dialog().queryByRole("button", { name: /Conversa/ })).toBeNull();
});

test("the owner publishes an agent that follows the channel after a warning about its instructions, and can remove it", async () => {
  const { data, writes } = await open({ general: { connected: true, agent: null, latest: null } });
  await press("Agente do canal");
  expect(dialog().getByText(/instruções de Estagiário/)).toBeTruthy();
  await typeIn(dialog().getByLabelText("Nome para mencionar"), "@not a handle");
  expect(button("Salvar em #general").hasAttribute("disabled")).toBe(true);
  await typeIn(dialog().getByLabelText("Nome para mencionar"), "@ajudante_1");
  await click(dialog().getByRole("switch", { name: "Acompanhar a conversa" }));
  data.general = { ...data.general, agent: { ...link, handle: "ajudante_1", follow: true } };
  await press("Salvar em #general");
  expect(writes).toEqual([["PUT", linkRoute, { agentId: intern.id, handle: "ajudante_1", follow: true }]]);

  await press("Agente do canal");
  await click(dialog().getByRole("button", { name: "Remover do canal" }));
  expect(writes).toHaveLength(1);
  await click(dialog().getByRole("button", { name: "Remover do canal" }));
  expect(writes.slice(1)).toEqual([["DELETE", linkRoute, undefined]]);
});

const field = () => dialog().getByRole("combobox", { name: "Agente" });
const save = () => button("Salvar em #general");
const saved = (agentId: string, handle: string, follow = false): Write => [
  "PUT",
  linkRoute,
  { agentId, handle, follow },
];

test("changing the channel's agent keeps the one it was copied from after a rename, not a namesake", async () => {
  const { writes } = await open({
    agents: [
      { ...intern, id: "aldo", name: "Aldo" },
      { ...intern, id: "namesake" },
      { ...intern, name: "Bia" },
    ],
  });
  await press("Agente do canal");
  await press("Alterar agente");
  expect(field().textContent).toBe("Bia");
  expect(dialog().getByText(/instruções de Bia/)).toBeTruthy();
  await click(dialog().getByRole("switch", { name: "Acompanhar a conversa" }));
  await press("Salvar em #general");
  expect(writes).toEqual([saved(intern.id, "Estagiário", true)]);
});

test.each([
  ["is gone", link],
  ["is unknown", { ...link, agentId: undefined }],
])("when the agent behind the channel's %s, nothing is published until the owner picks one", async (_case, agent) => {
  const { writes } = await open({
    agents: [
      { ...intern, id: "aldo", name: "Aldo" },
      { ...intern, id: "namesake" },
    ],
    general: { connected: true, agent, latest: null },
  });
  await press("Agente do canal");
  await press("Alterar agente");
  expect(dialog().getByText(/Este agente mudou ou foi removido/)).toBeTruthy();
  expect(save().hasAttribute("disabled")).toBe(true);
  await act(async () => fireEvent.submit(save()));
  expect(writes).toEqual([]);

  await pick(field(), "Aldo");
  expect(dialog().getByText(/instruções de Aldo/)).toBeTruthy();
  await press("Salvar em #general");
  expect(writes).toEqual([saved("aldo", "Aldo")]);
});

test("an agent deleted while the owner is publishing it is not replaced by another", async () => {
  const { data, writes, live } = await open({ general: { connected: true, agent: null, latest: null } });
  await press("Agente do canal");
  expect(field().textContent).toBe(intern.name);
  data.agents = [{ ...intern, id: "aldo", name: "Aldo" }];
  await live("refresh");
  expect(dialog().getByText(/Este agente mudou ou foi removido/)).toBeTruthy();
  expect(save().hasAttribute("disabled")).toBe(true);
  await act(async () => fireEvent.submit(save()));
  expect(writes).toEqual([]);
});

test("a member sees the channel's agent and whether it follows, with nothing to change", async () => {
  await open(
    { general: { connected: false, agent: { ...link, agentId: undefined, follow: true }, latest: null } },
    { org: { ...agentTeam, role: "member" } },
  );
  await press("Agente do canal");
  expect(dialog().getByText("@Estagiário")).toBeTruthy();
  expect(dialog().getByText(/Até 12 mensagens/)).toBeTruthy();
  expect(dialog().getByText(/Só o proprietário da área de trabalho pode receber respostas/)).toBeTruthy();
  expect(dialog().queryByRole("button", { name: /Alterar agente|Remover do canal/ })).toBeNull();
});

test("a workspace without agent chat never asks for it and sends mentions as usual", async () => {
  const { reads, writes } = await open({}, { org: team });
  await say("@Estagiário hello");
  expect(writes).toEqual([["POST", chatRoute, { id: uuid, text: "@Estagiário hello" }]]);
  await press("Meus agentes");
  expect(dialog().getByRole("button", { name: "Novo pedido" })).toBeTruthy();
  expect(screen().queryByRole("button", { name: /Conversar|Agente do canal/ })).toBeNull();
  expect(reads.filter((path) => path.includes("/agent-chat/"))).toEqual([]);
});
