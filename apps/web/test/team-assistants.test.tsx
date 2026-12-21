import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import type { Agent, DeskData, Run } from "@/pages/team-chat/assistants/api";
import { createFakeApi, ENG_ID, GENERAL_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { serveTeam, team } from "./fakes/team-chat";
import { pick, typeIn } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

let restore: (() => void) | undefined;
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  restore?.();
  localStorage.clear();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

const profile = {
  name: "Lou",
  instructions: "Write a short update.",
  memory: "Use a friendly tone.",
  provider: "manual",
} as const;
const agent: Agent = { ...profile, id: "lou" };
const task: Run = {
  id: "draft",
  agentId: agent.id,
  channelId: GENERAL_ID,
  agentName: "Lou",
  createdAt: NOW.toISOString(),
  provider: "manual",
  status: "pending",
  output: null,
  prompt: "Explain the delay.\n\nWaiting on the printer.",
  input: "Write a short update.\n\nUse a friendly tone.\n\nExplain the delay.\n\nWaiting on the printer.",
};
const dialog = () => within(screen().getByRole("dialog"));
const button = (name: string | RegExp) => dialog().getByRole("button", { name });
const type = (label: string, value: string) => typeIn(dialog().getByLabelText(label), value);
const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(6);
};
const press = (name: string | RegExp) => click(button(name));
const ack = () => Response.json({ ok: true });
const root = `/api/app/organizations/${ORG_ID}`;

async function openDesk(
  data: DeskData,
  change: (path: string, method?: string) => Response | Promise<Response> | undefined,
) {
  const state = seedState();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [team];
  const writes: unknown[] = [];
  restore = serveTeam({
    handle(url, { method, body }) {
      if (method === "GET") return url.pathname === `${root}/assistants` ? Response.json(data) : undefined;
      const path = `${url.pathname.slice(root.length)}${url.search}`;
      writes.push([method, path, body && JSON.parse(String(body))]);
      return change(path, method);
    },
  });
  const { sockets } = await renderApp(`/org/${ORG_ID}`, { api: createFakeApi(state) });
  const menu = screen().queryByRole("button", { name: "Abrir menu" });
  if (menu) await click(menu);
  await click(screen().getByRole("button", { name: "Meus agentes" }));
  const refresh = async () => {
    await act(async () => sockets.last().onmessage?.({ data: "refresh" }));
    await settle(6);
  };
  return { writes, refresh };
}

test("a manual request copies the full private prompt and only posts after separate approval", async () => {
  const data: DeskData = { agents: [], runs: [], routines: [] };
  const reply = "The print shop needs one more day.";
  const result = Promise.withResolvers<Response>();
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  const { writes } = await openDesk(data, (path) => {
    if (path === "/assistants") {
      data.agents.push(agent);
      return Response.json({ agent });
    }
    if (path === "/runs") {
      if (!data.runs.length) {
        data.runs.push(task);
        return new Response(null, { status: 503 });
      }
      return Response.json({ run: task });
    }
    if (path === "/runs/draft/result") return result.promise;
    if (path === "/runs/draft/publish") {
      data.runs = [{ ...task, status: "published", output: reply }];
      return ack();
    }
  });
  await press("Criar agente");
  await type("Nome", "Lou");
  await type("Instruções", "Write a short update.");
  await type("Memória", "Use a friendly tone.");
  await press("Criar agente");
  await type("Pedido", "Explain the delay.");
  await type("Notas para este pedido (opcional)", "Waiting on the printer.");
  await press("Preparar pedido");
  expect(dialog().getByRole("alert")).toBeTruthy();
  await press("Preparar pedido");
  expect(writes).toEqual([
    ["POST", "/assistants", profile],
    [
      "POST",
      "/runs",
      { id: expect.stringMatching(/^[a-f\d-]{36}$/), agentId: "lou", channelId: GENERAL_ID, prompt: task.prompt },
    ],
    writes[1],
  ]);
  expect(dialog().queryByLabelText("Comando do terminal")).toBeNull();
  await press("Copiar pedido");
  expect(copied).toBe(task.input);
  await type("Resposta particular", reply);
  const save = button("Salvar para revisar");
  await act(async () => {
    fireEvent.click(save);
    fireEvent.click(save);
  });
  expect(writes.slice(3)).toEqual([["POST", "/runs/draft/result", { text: reply }]]);
  data.runs = [{ ...task, status: "review", output: reply }];
  await act(async () => result.resolve(ack()));
  await settle(6);
  expect(dialog().getByText(reply)).toBeTruthy();
  expect(writes).toHaveLength(4);
  await press("Aprovar e publicar em #general");
  expect(writes.slice(4)).toEqual([["POST", "/runs/draft/publish", {}]]);
  expect(dialog().queryByRole("button", { name: /Aprovar/ })).toBeNull();
  await press("Voltar");
  await click(dialog().getByText("Histórico"));
  expect(button(/Publicada/)).toBeTruthy();
});

test("runner codes stay separate from the command and disappear on claim, then a live reply names its original destination", async () => {
  const local: Run = {
    ...task,
    provider: "ollama",
    channelId: ENG_ID,
    agentName: "Lou & Co",
    prompt: "Summarize the plan",
  };
  const data: DeskData = { agents: [{ ...agent, provider: "ollama" }], runs: [local], routines: [] };
  const codes = ["a".repeat(43), "b".repeat(43)];
  const { writes, refresh } = await openDesk(data, (path) => {
    if (path === "/runs/draft/handoff")
      return Response.json({ code: codes.shift(), expiresAt: new Date(Date.now() + 900_000).toISOString() });
    if (path === "/runs/draft/cancel") {
      data.runs = [{ ...local, status: "cancelled" }];
      return ack();
    }
  });
  await press(/Summarize the plan/);
  await press("Gerar código de uso único");
  const code = () => dialog().getByLabelText("Código de uso único");
  expect(code().getAttribute("value")).toBe("a".repeat(43));
  expect(code().hasAttribute("readonly")).toBe(true);
  expect(dialog().getByLabelText("Comando do terminal").getAttribute("value")).toBe(
    "bun apps/worker/scripts/runner.ts http://localhost:3000",
  );
  await press("Substituir código");
  expect(code().getAttribute("value")).toBe("b".repeat(43));
  data.runs = [{ ...local, status: "running" }];
  await refresh();
  expect(dialog().queryByLabelText("Código de uso único")).toBeNull();
  data.runs = [{ ...local, status: "review", output: "The launch is on Friday." }];
  await refresh();
  expect(dialog().getByText("The launch is on Friday.")).toBeTruthy();
  expect(button("Aprovar e publicar em #engineering")).toBeTruthy();
  await press("Cancelar pedido");
  expect(writes).toEqual([
    ["POST", "/runs/draft/handoff", {}],
    ["POST", "/runs/draft/handoff", {}],
  ]);
  await press("Cancelar pedido");
  expect(writes.slice(2)).toEqual([["POST", "/runs/draft/cancel", {}]]);
  expect(dialog().queryByText("The launch is on Friday.")).toBeNull();
});

test("a profile and its daily routine use the chosen provider and UTC hour, with separate deletion confirmations", async () => {
  const data: DeskData = { agents: [agent], runs: [], routines: [] };
  const routine = { id: "daily", agentId: "lou", channelId: GENERAL_ID, prompt: "Prepare the agenda", utcHour: 14 };
  const { writes } = await openDesk(data, (path, method) => {
    if (path === "/assistants/lou") {
      if (method === "DELETE") {
        data.agents = [];
        return ack();
      }
      const edited: Agent = { ...agent, provider: "claude", memory: "" };
      data.agents = [edited];
      return Response.json({ agent: edited });
    }
    if (path === "/routines") {
      data.routines = [routine];
      return Response.json({ routine });
    }
    if (path === "/routines/daily") {
      data.routines = [];
      return ack();
    }
  });
  await press("Gerenciar agentes");
  await press(/Lou/);
  await type("Memória", "");
  await pick(dialog().getByLabelText("Como obter respostas"), /Claude/);
  await press("Salvar alterações");
  expect(button(/Lou.*Claude/)).toBeTruthy();
  await press("Voltar");
  await press("Rotinas");
  await press("Nova rotina diária");
  await type("Pedido", "Prepare the agenda");
  await pick(dialog().getByLabelText("Horário diário (UTC)"), "14:00");
  await press("Criar rotina");
  await click(dialog().getByText(/14:00 UTC/));
  expect(dialog().getByText(routine.prompt)).toBeTruthy();
  await press("Apagar rotina");
  expect(writes).toEqual([
    ["PUT", "/assistants/lou", { ...profile, provider: "claude", memory: "" }],
    ["POST", "/routines", { agentId: "lou", channelId: GENERAL_ID, prompt: routine.prompt, utcHour: 14 }],
  ]);
  await press("Apagar rotina");
  expect(writes.slice(2)).toEqual([["DELETE", "/routines/daily", undefined]]);
  expect(dialog().queryByText(/14:00 UTC/)).toBeNull();
  await press("Voltar");
  await press("Gerenciar agentes");
  await press(/Lou/);
  await press("Apagar agente");
  await press("Cancelar");
  expect(writes).toHaveLength(3);
  await press("Apagar agente");
  await press("Apagar agente");
  expect(writes.slice(3)).toEqual([["DELETE", "/assistants/lou", undefined]]);
  expect(button("Criar agente")).toBeTruthy();
});
