import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState } from "./fake-api";
import { line, serveTeam, team } from "./fakes/team-chat";
import { renderApp, screen, settle } from "./render";

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  localStorage.clear();
});

const root = `/api/app/organizations/${ORG_ID}`;
const upload = `${root}/channels/${GENERAL_ID}/files`;
const workspace = (options: Parameters<typeof serveTeam>[0]) => {
  const state = seedState();
  if (!state.me) throw new Error("Missing session");
  state.me.organizations = [team];
  restore = serveTeam(options);
  return renderApp(`/org/${ORG_ID}`, { api: createFakeApi(state) });
};
const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(5);
};
const pick = async (...files: File[]) => {
  await act(async () => fireEvent.change(screen().getByLabelText("Anexar arquivo"), { target: { files } }));
  await settle();
};
const dialog = () => within(screen().getByRole("dialog"));
const drive = async () => {
  const menu = screen().queryByRole("button", { name: "Abrir menu" });
  if (menu) await click(menu);
  await click(screen().getByRole("button", { name: "Drive" }));
  return dialog();
};

test("an attachment is a separate raw message, stays in its channel on retry and refreshes the cached Drive", async () => {
  const file = new File(["A+B"], "Ações #1 + 2.txt", { type: "text/plain" });
  const attachment = { id: "file-1", name: file.name, size: file.size };
  const messages = [line(1, "Notes")];
  const message = { ...line(2, "", "u-walter"), attachment };
  const attempts: Request[] = [];
  const first = Promise.withResolvers<Response>();
  const { router } = await workspace({
    messages,
    handle(url, init) {
      if (url.pathname === `${root}/files`)
        return Response.json({ files: attempts.length ? [{ ...message, ...attachment }] : [], hasMore: false });
      if (url.pathname !== upload) return;
      attempts.push(new Request(url, init));
      if (attempts.length === 1) return first.promise;
      messages.push(message);
      return Response.json({ message });
    },
  });
  const empty = await drive();
  expect(empty.getByText(/nas conversas/)).toBeTruthy();
  await click(empty.getByRole("button", { name: "Fechar" }));
  const composer = screen().getByLabelText("Mensagem para #general");
  await act(async () => fireEvent.change(composer, { target: { value: "A draft for later" } }));
  const add = screen().getByRole("button", { name: "Adicionar" });
  await act(async () => fireEvent.keyDown(add, { key: "Enter" }));
  await click(screen().getByRole("menuitem", { name: "Anexar arquivo" }));
  await pick(file);
  expect(dialog().getByText(file.name)).toBeTruthy();
  expect(attempts).toHaveLength(0);
  const send = dialog().getByRole("button", { name: "Enviar" });
  await act(async () => {
    fireEvent.click(send);
    fireEvent.click(send);
  });
  expect(attempts).toHaveLength(1);
  const [request] = attempts;
  if (!request) throw new Error("Missing file upload");
  expect(request.method).toBe("POST");
  expect(request.headers.get("content-type")).toBe("application/octet-stream");
  expect(await request.text()).toBe("A+B");
  const query = new URL(request.url).searchParams;
  expect(query.get("name")).toBe(file.name);
  expect(query.get("id")).toMatch(/^[a-f\d-]{36}$/);

  const navigate = async (channelId: string) => {
    await act(() => router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: ORG_ID, channelId } }));
    await settle();
  };
  await navigate(ENG_ID);
  await act(async () => first.resolve(new Response(null, { status: 503 })));
  await settle();
  expect(screen().queryByRole("dialog")).toBeNull();
  expect(screen().getByLabelText("Mensagem para #engineering")).toBeTruthy();
  await navigate(GENERAL_ID);
  expect(dialog().getByRole("alert")).toBeTruthy();
  await click(dialog().getByRole("button", { name: "Tentar de novo" }));
  const id = query.get("id");
  expect(attempts.map(({ url }) => new URL(url).searchParams.get("id"))).toEqual([id, id]);
  expect(screen().getByDisplayValue("A draft for later")).toBeTruthy();
  const download = within(screen().getByRole("log")).getByRole("link", { name: /Baixar.*Ações/ });
  expect(download.getAttribute("href")).toBe(`${root}/files/file-1`);
  expect(download.getAttribute("download")).toBe(file.name);
  expect((await drive()).getByRole("link", { name: /Ações/ }).getAttribute("href")).toBe(`${root}/files/file-1`);
});

test("an empty or oversized file never leaves the device and a valid selection can be canceled", async () => {
  const posts: string[] = [];
  await workspace({
    post(path) {
      posts.push(path);
      return new Response(null, { status: 400 });
    },
  });
  await pick(new File([], "blank.csv"));
  expect(screen().getByRole("alert").textContent).toContain("vazio");
  await pick(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "report.zip"));
  expect(screen().getByText(/report.zip.*10 MB/)).toBeTruthy();
  expect(screen().queryByRole("dialog")).toBeNull();
  const notes = new File(["new"], "notes.txt");
  await pick(notes, new File(["stock"], "stock.csv"));
  expect(screen().getByText(/um arquivo por vez/)).toBeTruthy();
  await pick(notes);
  await click(dialog().getByRole("button", { name: "Cancelar" }));
  expect(screen().queryByRole("dialog")).toBeNull();
  expect(posts).toEqual([]);
});

test("a storage conflict explains the limit instead of resending the same file", async () => {
  await workspace({
    post: () => Response.json({ error: { code: "file.limit", message: "Storage full" } }, { status: 409 }),
  });
  await pick(new File(["cost,total"], "costs.csv"));
  await click(dialog().getByRole("button", { name: "Enviar" }));
  expect(dialog().getByRole("alert").textContent).toContain("armazenamento");
  expect(dialog().queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  await click(dialog().getByRole("button", { name: "Cancelar" }));
  expect(screen().queryByRole("dialog")).toBeNull();
});

test("Drive reads earlier files by sequence, keeps downloads on error and refreshes after a teammate posts", async () => {
  const newest = { ...line(32, ""), channelId: ENG_ID, name: "plan.pdf", size: 6000 };
  const older = { ...line(9, ""), name: "orders.xlsx", size: 705 };
  const firstPage = [newest];
  let busy = true;
  const { sockets } = await workspace({
    handle(url) {
      if (url.pathname !== `${root}/files`) return;
      const before = url.searchParams.get("before");
      if (!before) return Response.json({ files: firstPage, hasMore: true });
      if (before !== "32") return new Response(null, { status: 400 });
      if (busy) return new Response(null, { status: 503 });
      return Response.json({ files: [older], hasMore: false });
    },
  });
  const list = await drive();
  await click(list.getByRole("button", { name: "Carregar mais" }));
  expect(list.getByRole("link", { name: /plan.pdf.*#engineering/ }).getAttribute("download")).toBe("plan.pdf");
  busy = false;
  await click(list.getByRole("button", { name: "Tentar de novo" }));
  expect(list.getByRole("link", { name: /orders.xlsx/ }).getAttribute("href")).toBe(`${root}/files/line-9`);
  expect(list.queryByRole("button", { name: "Carregar mais" })).toBeNull();
  firstPage.unshift({ ...newest, id: "latest", seq: 40, name: "summary.pdf" });
  await act(async () => sockets.last().onmessage?.({ data: "refresh" }));
  await settle();
  expect(list.getAllByRole("link").map((link) => link.getAttribute("download"))).toEqual([
    "summary.pdf",
    "plan.pdf",
    "orders.xlsx",
  ]);
});

test("an approved reply names both the agent and the member even when I approved it", async () => {
  await workspace({ messages: [{ ...line(1, "Ready", "u-walter"), agentName: "Lumi" }] });
  expect(within(screen().getByRole("log")).getByTitle("Lumi · aprovado por Walter")).toBeTruthy();
});
