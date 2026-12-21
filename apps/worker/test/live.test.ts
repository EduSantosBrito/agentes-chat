import { beforeAll, expect, test } from "bun:test";
import type { WebSocket as TestSocket } from "miniflare";
import { broadcast } from "../src/broadcast";
import { joinTeam, local, makeTeam, origin, post, runtime, setup } from "./runtime";

setup();
let team: Awaited<ReturnType<typeof makeTeam>>;

beforeAll(async () => {
  team = await makeTeam();
});

function upgrade(base: string, cookie: string, from = origin, scoped = false) {
  return runtime.dispatchFetch(new URL(`${base}/live${scoped ? "?topics=1" : ""}`, local), {
    headers: { cookie, origin: from, upgrade: "websocket" },
  });
}

async function connect(cookie: string, scoped = false) {
  const response = await upgrade(team.base, cookie, origin, scoped);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("Missing socket after upgrade");
  socket.accept();
  return socket;
}

function nextFrame(socket: TestSocket) {
  return new Promise<unknown>((resolve) => {
    socket.addEventListener("message", (event) => resolve(event.data), { once: true });
  });
}

test("one broken connection cannot prevent later peers from receiving the hint", () => {
  const received: string[] = [];
  const disconnected = () => {
    throw new Error("Disconnected");
  };
  const broken = { readyState: WebSocket.OPEN, send: disconnected, close: disconnected };
  const healthy = { readyState: WebSocket.OPEN, send: (data: string) => received.push(data), close: () => {} };
  expect(broadcast([broken, healthy], () => "messages")).toBe(1);
  expect(received).toEqual(["messages"]);
});

test("only a same-origin WebSocket upgrade by a workspace member can subscribe", async () => {
  const { base, cookie } = team;
  expect((await upgrade(base, "")).status).toBe(401);
  expect((await upgrade(base, cookie, "https://elsewhere.example.com")).status).toBe(403);
  expect((await upgrade("/api/app/organizations/other", cookie)).status).toBe(404);
  expect((await fetch(new URL(`${base}/live`, local), { headers: { cookie, origin } })).status).toBe(426);
  expect((await post(`${base}/live`, {}, { cookie })).status).toBe(404);
});

test("members receive refresh hints after hibernation but cannot publish frames", async () => {
  const { base, cookie, organization, generalChannelId } = team;
  const owner = await connect(cookie);
  const joined = nextFrame(owner);
  const guestCookie = await joinTeam(team, "lia@example.com");
  expect(await joined).toBe("refresh");
  const guest = await connect(guestCookie, true);
  await runtime.unsafeEvictDurableObject("chat", "TeamLive", { name: organization.id, webSockets: "hibernate" });

  const posted = Promise.all([nextFrame(owner), nextFrame(guest)]);
  const message = { id: crypto.randomUUID(), text: "Private message" };
  const sent = await post(`${base}/channels/${generalChannelId}/messages`, message, { cookie: guestCookie });
  expect(sent.ok).toBe(true);
  expect(await posted).toEqual(["refresh", "messages"]);

  const frames: unknown[] = [];
  owner.addEventListener("message", (event) => frames.push(event.data));
  const closed = new Promise<number>((resolve) => guest.addEventListener("close", (event) => resolve(event.code)));
  guest.send("client-supplied payload");
  expect(await closed).toBe(1008);
  const created = nextFrame(owner);
  expect((await post(`${base}/channels`, { name: "support" }, { cookie })).ok).toBe(true);
  await created;
  expect(frames).toEqual(["refresh"]);
  const goodbye = new Promise<number>((resolve) => owner.addEventListener("close", (event) => resolve(event.code)));
  owner.close(1000);
  expect(await goodbye).toBe(1000);
});
