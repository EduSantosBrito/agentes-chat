import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { serveTeam, team } from "./fakes/team-chat";
import { renderApp, screen, settle } from "./render";

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  localStorage.clear();
});
async function open(handle: NonNullable<Parameters<typeof serveTeam>[0]>["handle"], boat?: "standard") {
  const state = seedState();
  if (!state.me || !team.teamChat) throw new Error("Missing session");
  state.me.organizations = [{ ...team, teamChat: { ...team.teamChat, boat } }];
  restore = serveTeam({ handle });
  await renderApp(`/org/${ORG_ID}`, { api: createFakeApi(state) });
  const menu = screen().queryByRole("button", { name: "Abrir menu" });
  if (menu) await click(menu);
}
async function click(el: HTMLElement) {
  await act(async () => fireEvent.click(el));
  await settle(5);
}
const current = () => within(screen().getByRole("dialog"));
test("document length includes a final newline without dropping pasted text", async () => {
  await open((url) => (url.pathname.endsWith("/documents") ? Response.json({ documents: [] }) : undefined));
  await click(screen().getByText("Documentos da equipe"));
  await click(current().getByText("Novo documento"));
  fireEvent.change(current().getByLabelText("Título do documento"), { target: { value: "Agenda" } });
  const body = current().getByLabelText("Conteúdo");
  const save = current().getByRole("button", { name: "Salvar" });
  const pasted = `${"x".repeat(4000)}\n`;
  fireEvent.change(body, { target: { value: pasted } });
  expect(body.getAttribute("aria-invalid")).toBe("true");
  expect(save.hasAttribute("disabled")).toBe(true);
  expect(body).toHaveProperty("value", pasted);
  fireEvent.change(body, { target: { value: pasted.slice(1) } });
  expect(save.hasAttribute("disabled")).toBe(false);
});

test("a stale save leaves the local draft intact until the user chooses the newer document", async () => {
  let body = "Team";
  let offline = false;
  await open((url, init) => {
    if (offline) return Response.json({ error: { code: "unavailable", message: "Retry" } }, { status: 503 });
    if (url.pathname.endsWith("/documents"))
      return Response.json({ documents: [{ id: "1", revision: 1, title: "Agenda", body }] });
    if (init.method === "PUT") {
      body = "Updated";
      return Response.json({ error: { code: "document.conflict", message: "Conflict" } }, { status: 409 });
    }
  });
  expect(screen().queryByText("Tarefas remotas")).toBeNull();
  await click(screen().getByText("Documentos da equipe"));
  await click(current().getByText("Agenda"));
  const text = current().getByDisplayValue("Team");
  fireEvent.change(text, { target: { value: "Private draft" } });
  await click(current().getByRole("button", { name: "Salvar" }));
  offline = true;
  await click(current().getByText("Recarregar"));
  expect(current().getByText(/Não foi possível carregar/)).toBeTruthy();
  expect(current().getByDisplayValue("Private draft")).toBeTruthy();
  offline = false;
  await click(current().getByText("Recarregar"));
  expect(current().getByDisplayValue("Updated")).toBeTruthy();
});
test("internet-enabled Boat execution needs approval for the exact command and reuses its id on a lost response", async () => {
  const requests: unknown[] = [];
  await open((url, init) => {
    if (!url.pathname.endsWith("/boat")) return;
    if (init.method === "POST") {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({ error: { code: "unknown", message: "Retry" } }, { status: 503 });
    }
    return Response.json({ enabled: true, jobs: [] });
  }, "standard");
  await click(screen().getByText("Tarefas remotas"));
  expect(current().getByText(/portas que você abrir/)).toBeTruthy();
  const command = current().getByRole("textbox");
  const run = current().getByRole("button", { name: "Executar no Boat" });
  fireEvent.change(command, { target: { value: `${"x".repeat(2000)}\n` } });
  await click(current().getByRole("checkbox"));
  expect(run.hasAttribute("disabled")).toBe(true);
  expect(command.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(command, { target: { value: "pwd" } });
  await click(current().getByRole("checkbox"));
  fireEvent.change(command, { target: { value: "date" } });
  await click(run);
  expect(requests).toEqual([]);
  await click(current().getByRole("checkbox"));
  await click(run);
  await click(run);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({ id: expect.any(String), command: "date", network: "standard", confirmed: true });
  expect(requests[1]).toEqual(requests[0]);
});
