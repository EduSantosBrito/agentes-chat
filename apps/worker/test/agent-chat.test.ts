import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Request as Outbound, Response } from "miniflare";
import { z } from "zod";
import { connection, fakeCodex } from "./codex-fixture";
import { get, joinTeam, local, logs, makeTeam, origin, post, runtime, setup } from "./runtime";

const reply = "Codex test reply";
const turnShape = z.strictObject({
  id: z.uuid(),
  text: z.string(),
  createdAt: z.iso.datetime(),
  status: z.enum(["pending", "done", "failed"]),
  reply: z.string().nullable(),
});
const channelShape = z.strictObject({
  connected: z.boolean(),
  agent: z
    .strictObject({
      id: z.uuid(),
      name: z.string(),
      handle: z.string(),
      follow: z.boolean(),
      agentId: z.uuid().optional(),
    })
    .nullable(),
  latest: turnShape.nullable(),
});
const historyShape = z.object({
  messages: z.array(
    z.object({
      id: z.string(),
      userId: z.string(),
      text: z.string(),
      agentName: z.string().optional(),
      automatic: z.literal(true).optional(),
    }),
  ),
});

type Gate = { matches: (request: Outbound) => boolean; answer: (request: Outbound) => Promise<Response | null> };

/** Boat as the provider's own fixture plays it, with every call recorded and one of them held or refused on demand. */
function boat() {
  const prompts: string[] = [];
  const calls: string[] = [];
  const respond = fakeCodex((text) => prompts.push(text));
  const fake = {
    prompts,
    calls,
    respond,
    gate: null as Gate | null,
    created: () => calls.filter((call) => call === "POST /api/v1/sandboxes").length,
    deleted: () => calls.filter((call) => call.startsWith("DELETE ")).length,
    outbound: async (request: Outbound): Promise<Response> => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`);
      const answer = fake.gate?.matches(request) ? await fake.gate.answer(request) : null;
      return answer ?? respond(request);
    },
  };
  return fake;
}

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  do {
    const value = await read();
    if (value) return value;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${what}`);
}

const sweep = async () => (await runtime.getWorker()).scheduled();
const freed = async () => {
  const db = await runtime.getD1Database("DB");
  await until(async () => !(await db.prepare("SELECT 1 FROM agent_turns WHERE active = 1").first()), "a free slot");
};

/** The one event of the failed turn, without its IDs. Nothing Boat or the person said can be in the log. */
async function failure() {
  const failures = () => logs.filter((log) => log.includes("agent_chat.failed"));
  await until(async () => failures().length > 0, "the failure's event");
  expect(failures()).toHaveLength(1);
  expect(logs.join("\n")).not.toMatch(/credential|Hello|boat\.dev|bx_|private words/);
  const fields = Array.from(
    (failures()[0] ?? "").matchAll(/(\w+): (\[[^\]]*\]|'[^']*'|\d+)/g),
    ([, name, value = ""]) => [name, JSON.parse(value.replaceAll("'", '"'))],
  );
  const { runId, orgId, durationMs, ...event } = Object.fromEntries(fields);
  expect([typeof runId, typeof orgId, typeof durationMs]).toEqual(["string", "string", "number"]);
  return event;
}

function client(base: string, cookie: string) {
  const chat = `${base}/agent-chat`;
  const change = (method: string, path: string, body?: object) =>
    fetch(new URL(path, local), {
      method,
      headers: { origin, cookie, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  const history = async (id: string) => {
    const { turns } = z
      .object({ turns: z.array(turnShape) })
      .parse(await (await get(`${chat}/private/${id}`, cookie)).json());
    return turns;
  };
  const channel = async (id: string) => channelShape.parse(await (await get(`${chat}/channels/${id}`, cookie)).json());
  const messages = async (id: string) =>
    historyShape.parse(await (await get(`${base}/channels/${id}/messages`, cookie)).json()).messages;
  return {
    history,
    channel,
    messages,
    read: (path: string) => get(chat + path, cookie),
    say: (id: string, text: string) =>
      post(`${base}/channels/${id}/messages`, { id: crypto.randomUUID(), text }, { cookie }),
    assistant: async (profile: object = {}) => {
      const body = { name: "Ana", instructions: "Answer like a pirate", memory: "Likes tea", provider: "codex" };
      const created = await post(`${base}/assistants`, { ...body, ...profile }, { cookie });
      return z.object({ agent: z.object({ id: z.uuid() }) }).parse(await created.json()).agent.id;
    },
    forget: (id: string) => change("DELETE", `${base}/assistants/${id}`),
    link: (id: string, body: object) => change("PUT", `${chat}/channels/${id}`, body),
    unlink: (id: string) => change("DELETE", `${chat}/channels/${id}`),
    ask: (target: object, text: string, id: string = crypto.randomUUID(), extra: object = { confirmed: true }) =>
      post(`${chat}/turns`, { id, text, target, ...extra }, { cookie }),
    ended: (read: () => Promise<z.infer<typeof turnShape> | null | undefined>) =>
      until(async () => {
        const turn = await read();
        return turn && turn.status !== "pending" && turn;
      }, "the turn to end"),
  };
}

async function errorOf(response: globalThis.Response) {
  const { error } = z.object({ error: z.object({ code: z.string() }) }).parse(await response.json());
  return [response.status, error.code];
}

/** What the workspace tells this person's app: whether agents answer in the chat, and whether commands can run. */
async function offered(cookie: string) {
  const { organizations } = z
    .object({
      organizations: z.tuple([
        z.object({ teamChat: z.object({ agentChat: z.literal(true).optional(), boat: z.string().optional() }) }),
      ]),
    })
    .parse(await (await get("/api/app/me", cookie)).json());
  const { agentChat, boat } = organizations[0].teamChat;
  return { agentChat, boat };
}

const turnCount = async () =>
  (await runtime.getD1Database("DB")).prepare("SELECT count(*) AS n FROM agent_turns").first<number>("n");

describe.each([
  { name: "without a Boat key", enabled: false, key: undefined },
  { name: "with an empty Boat key", enabled: false, key: "" },
  { name: "with a blank Boat key", enabled: false, key: " " },
  { name: "while the key serves command jobs", enabled: true, key: connection.key },
])("$name", ({ enabled, key }) => {
  const fake = boat();
  setup(undefined, { enabled, key, outbound: fake.outbound });
  test("agent chat is off, and a confirmed request reaches no provider", async () => {
    const team = await makeTeam();
    const me = client(team.base, team.cookie);
    const agentId = await me.assistant();
    expect(await offered(team.cookie)).toEqual({ agentChat: undefined, boat: enabled ? "deny" : undefined });
    expect(await me.channel(team.generalChannelId)).toEqual({ connected: false, agent: null, latest: null });
    expect(await errorOf(await me.ask({ kind: "private", agentId }, "Hello"))).toEqual([
      403,
      "agent_chat.disconnected",
    ]);
    expect(await me.history(agentId)).toEqual([]);
    const profile = { agentId, handle: "ana", follow: false };
    expect(await errorOf(await me.link(team.generalChannelId, profile))).toEqual([403, "agent_chat.disconnected"]);
    expect((await me.channel(team.generalChannelId)).agent).toBeNull();
    expect((await me.unlink(team.generalChannelId)).status).toBe(200);
    await sweep();
    expect(fake.calls).toEqual([]);
  });
});

describe("with the Boat key", () => {
  let fake = boat();
  setup(undefined, {
    enabled: false,
    key: connection.key,
    outbound: (request) => fake.outbound(request),
  });
  let me: ReturnType<typeof client>;
  let guest: ReturnType<typeof client>;
  let guestCookie: string;
  let team: Awaited<ReturnType<typeof makeTeam>>;
  beforeAll(async () => {
    team = await makeTeam();
    me = client(team.base, team.cookie);
    guestCookie = await joinTeam(team, "lia@example.com");
    guest = client(team.base, guestCookie);
  });
  beforeEach(() => {
    fake = boat();
    logs.length = 0;
  });
  // A person can keep 20 assistants and send 30 requests a day, and every test makes its own.
  afterEach(async () => {
    const db = await runtime.getD1Database("DB");
    await db.batch([
      db.prepare("DELETE FROM assistants"),
      db.prepare("UPDATE agent_turns SET created_at = 0 WHERE active = 0"),
    ]);
  });

  async function newChannel(name: string) {
    const created = await post(`${team.base}/channels`, { name }, { cookie: team.cookie });
    return z.object({ channel: z.object({ id: z.uuid() }) }).parse(await created.json()).channel.id;
  }
  async function published(channelId: string, follow: boolean, handle = "ana") {
    const agentId = await me.assistant();
    expect((await me.link(channelId, { agentId, handle, follow })).status).toBe(200);
    const { agent } = await me.channel(channelId);
    if (!agent) throw new Error("Missing channel agent");
    return { kind: "channel", channelId, linkId: agent.id };
  }

  /** A request whose first step was lost, as the schedule finds it. */
  async function lost(agentId: string, createdAt: number, startedAt: number | null) {
    const db = await runtime.getD1Database("DB");
    const runId = crypto.randomUUID();
    await db
      .prepare(`INSERT INTO agent_turns (run_id, org_id, user_id, id, agent_id, text, created_at, started_at)
        SELECT ?, org_id, user_id, ?, id, 'Lost', ?, ? FROM assistants WHERE id = ?`)
      .bind(runId, crypto.randomUUID(), createdAt, startedAt, agentId)
      .run();
    return runId;
  }

  test("a private chat answers, remembers its earlier turns, and stays with its owner", async () => {
    const agentId = await me.assistant();
    const target = { kind: "private", agentId };
    const id = crypto.randomUUID();
    expect((await me.ask(target, "My cat is Miso", id, {})).status).toBe(400);
    expect((await me.ask(target, "My cat is Miso", id, { confirmed: false })).status).toBe(400);
    expect(fake.calls).toEqual([]);

    const sent = await me.ask(target, "My cat is Miso", id);
    expect(sent.status).toBe(202);
    const { turn } = z.object({ turn: turnShape }).parse(await sent.json());
    expect(turn).toMatchObject({ id, text: "My cat is Miso", status: "pending", reply: null });
    expect((await me.ask(target, "My cat is Miso", id)).status).toBe(200);
    expect(await errorOf(await me.ask(target, "Another", id))).toEqual([409, "agent_chat.conflict"]);
    expect(await errorOf(await me.ask(target, "Too soon"))).toEqual([409, "agent_chat.busy"]);
    expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toEqual({ ...turn, status: "done", reply });
    await freed();

    expect((await me.ask(target, "What is my cat called?")).status).toBe(202);
    await me.ended(async () => (await me.history(agentId)).at(-1));
    await freed();
    expect((await me.history(agentId)).map((past) => past.text)).toEqual(["My cat is Miso", "What is my cat called?"]);
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[0]).toContain("Answer like a pirate");
    expect(fake.prompts[0]).toContain("Likes tea");
    expect(fake.prompts[0]).not.toContain(reply);
    for (const text of ["My cat is Miso", reply, "What is my cat called?"]) expect(fake.prompts[1]).toContain(text);
    expect([fake.created(), fake.deleted()]).toEqual([2, 2]);

    // Another agent of the same person starts from nothing.
    const other = await me.assistant({ name: "Bento" });
    expect((await me.ask({ kind: "private", agentId: other }, "Hi")).status).toBe(202);
    await me.ended(async () => (await me.history(other)).at(-1));
    await freed();
    expect(fake.prompts[2]).not.toContain("Miso");

    expect((await guest.read(`/private/${agentId}`)).status).toBe(404);
    expect(await me.messages(team.generalChannelId)).toEqual([]);
    expect((await me.ask({ kind: "private", agentId: crypto.randomUUID() }, "Hi")).status).toBe(404);

    expect((await me.forget(agentId)).status).toBe(200);
    expect((await me.read(`/private/${agentId}`)).status).toBe(404);
    const db = await runtime.getD1Database("DB");
    const kept = await db.prepare("SELECT count(*) AS n FROM agent_turns WHERE text LIKE '%Miso%'").first();
    expect(kept).toEqual({ n: 0 });
  });

  test("only a confirmed mention wakes the channel's agent, and its one reply reaches everyone live", async () => {
    const channelId = await newChannel("mentions");
    const agentId = await me.assistant();
    const profile = { agentId, handle: "Aná", follow: false };
    expect((await guest.link(channelId, profile)).status).toBe(403);
    expect((await guest.unlink(channelId)).status).toBe(403);
    for (const handle of ["@ana", "a b", "", "a".repeat(41)])
      expect((await me.link(channelId, { ...profile, handle })).status).toBe(400);
    expect((await me.link(channelId, { ...profile, agentId: crypto.randomUUID() })).status).toBe(404);
    expect((await me.link(channelId, profile)).status).toBe(200);
    const seen = await guest.channel(channelId);
    expect(seen).toMatchObject({
      connected: false,
      agent: { name: "Ana", handle: "Aná", follow: false },
      latest: null,
    });
    const target = { kind: "channel", channelId, linkId: seen.agent?.id };

    expect((await guest.say(channelId, "@aná the launch is on Friday")).status).toBe(201);
    expect(await errorOf(await guest.ask(target, "@aná hello"))).toEqual([403, "agent_chat.disconnected"]);
    for (const text of ["hello @aná", "@anábela hello", "@aná-maria hello", "@aná+hello", "@ana hello"])
      expect((await me.ask(target, text)).status).toBe(400);
    expect(await me.messages(channelId)).toHaveLength(1);
    expect(fake.calls).toEqual([]);

    const live = await runtime.dispatchFetch(new URL(`${team.base}/live?topics=1`, local), {
      headers: { cookie: team.cookie, origin, upgrade: "websocket" },
    });
    const hints: unknown[] = [];
    live.webSocket?.accept();
    live.webSocket?.addEventListener("message", (event) => hints.push(event.data));
    const id = crypto.randomUUID();
    const text = "@ANÁ, when do we launch?".normalize("NFD");
    expect((await me.ask(target, text, id)).status).toBe(202);
    expect(await me.ended(async () => (await me.channel(channelId)).latest)).toMatchObject({
      id,
      status: "done",
      reply,
    });
    await freed();
    await until(async () => hints.length === 2, "both live hints");
    await sweep();
    expect((await me.ask(target, text, id)).status).toBe(200);
    live.webSocket?.close();

    const messages = await guest.messages(channelId);
    expect(messages.map((message) => [message.text, message.agentName, message.automatic])).toEqual([
      ["@aná the launch is on Friday", undefined, undefined],
      [text, undefined, undefined],
      [reply, "Ana", true],
    ]);
    expect(messages[1]?.id).toBe(id);
    expect(messages[2]?.userId).toBe(messages[1]?.userId);
    expect((await guest.channel(channelId)).latest).toBeNull();
    expect(hints).toEqual(["messages", "messages"]);
    expect(fake.prompts).toHaveLength(1);
    expect(fake.prompts[0]).toContain("Answer like a pirate");
    for (const secret of ["Likes tea", "Friday"]) expect(fake.prompts[0]).not.toContain(secret);
    expect([fake.created(), fake.deleted()]).toEqual([1, 1]);
  });

  test("only the owner sees which assistant a channel's agent is, and it stays the same when linked again", async () => {
    const channelId = await newChannel("link-owner");
    const agentId = await me.assistant();
    const linkIds: unknown[] = [];
    for (const handle of ["ana", "bia"]) {
      expect((await me.link(channelId, { agentId, handle, follow: false })).status).toBe(200);
      const { agent } = await me.channel(channelId);
      expect(agent).toMatchObject({ agentId, handle });
      linkIds.push(agent?.id);
      const seen = (await guest.channel(channelId)).agent;
      expect(seen).toMatchObject({ id: agent?.id, handle });
      expect(seen).not.toHaveProperty("agentId");
    }
    expect(new Set(linkIds).size).toBe(2);
  });

  test("following sends the 12 newest messages of that channel since the link, and nothing else", async () => {
    const channelId = await newChannel("followed");
    const elsewhere = await newChannel("elsewhere");
    expect((await me.say(channelId, "before-the-link")).status).toBe(201);
    const target = await published(channelId, true);
    expect((await guest.say(elsewhere, "other-channel")).status).toBe(201);
    for (let n = 1; n <= 13; n++) expect((await (n === 13 ? me : guest).say(channelId, `note-${n}.`)).status).toBe(201);
    let release = () => {};
    const blocked = new Promise<null>((resolve) => {
      release = () => resolve(null);
    });
    fake.gate = { matches: (request) => request.method === "POST", answer: () => blocked };
    expect((await me.ask(target, "@ana summarize")).status).toBe(202);
    expect((await guest.say(channelId, "after-the-request")).status).toBe(201);
    release();
    await me.ended(async () => (await me.channel(channelId)).latest);
    await freed();
    const [prompt] = fake.prompts;
    for (let n = 2; n <= 13; n++)
      expect(prompt).toContain(JSON.stringify({ from: n === 13 ? "user" : "teammate 1", text: `note-${n}.` }));
    for (const text of ["before-the-link", "other-channel", "note-1.", "after-the-request", "Likes tea", "Lia", "Nilo"])
      expect(prompt).not.toContain(text);
  });

  test.each(["replaced", "removed", "deleted"])("a reply never arrives after its agent was %s", async (how) => {
    const channelId = await newChannel(`withdrawn-${how}`);
    const agentId = await me.assistant();
    const profile = { agentId, handle: "ana", follow: false };
    expect((await me.link(channelId, profile)).status).toBe(200);
    const target = { kind: "channel", channelId, linkId: (await me.channel(channelId)).agent?.id };
    expect((await me.ask(target, "@ana hello")).status).toBe(202);
    await until(async () => fake.prompts.length === 1, "the prompt");
    if (how === "replaced") expect((await me.link(channelId, profile)).status).toBe(200);
    if (how === "removed") expect((await me.unlink(channelId)).status).toBe(200);
    if (how === "deleted") expect((await me.forget(agentId)).status).toBe(200);
    expect(await me.ended(async () => (await me.channel(channelId)).latest)).toMatchObject({
      status: "failed",
      reply: null,
    });
    await freed();
    expect((await me.messages(channelId)).map((message) => message.text)).toEqual(["@ana hello"]);
    expect(fake.deleted()).toBe(1);
    expect(await errorOf(await me.ask(target, "@ana again"))).toEqual([404, "agent_chat.missing"]);
    expect(await me.messages(channelId)).toHaveLength(1);
  });

  test.each(["deleted", "unlinked", "late", "too late to read an answer"])(
    "no prompt leaves when its agent is %s while the VM starts",
    async (how) => {
      const channelId = await newChannel(`starting-${how.length}`);
      const agentId = await me.assistant();
      expect((await me.link(channelId, { agentId, handle: "ana", follow: false })).status).toBe(200);
      const linkId = (await me.channel(channelId)).agent?.id;
      let release = () => {};
      const blocked = new Promise<null>((resolve) => {
        release = () => resolve(null);
      });
      let checking = false;
      fake.gate = {
        matches: (request) => request.method === "GET" && new URL(request.url).pathname.includes("/sandboxes/"),
        answer: () => {
          checking = true;
          return blocked;
        },
      };
      const target = how === "deleted" ? { kind: "private", agentId } : { kind: "channel", channelId, linkId };
      expect((await me.ask(target, "@ana hello")).status).toBe(202);
      await until(async () => checking, "the readiness check");
      if (how === "deleted") expect((await me.forget(agentId)).status).toBe(200);
      if (how === "unlinked") expect((await me.unlink(channelId)).status).toBe(200);
      const age = how === "late" ? 100_000 : how === "too late to read an answer" ? 90_000 : 0;
      if (age)
        await (await runtime.getD1Database("DB"))
          .prepare("UPDATE agent_turns SET created_at = created_at - ? WHERE active = 1")
          .bind(age)
          .run();
      release();
      await freed();
      expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([1, 0, 1]);
      if (age)
        expect(await failure()).toEqual({
          event: "agent_chat.failed",
          reason: "start",
          stage: "revalidation",
          cause: "late",
        });
      expect((await me.messages(channelId)).filter((message) => message.agentName)).toEqual([]);
    },
  );

  test("deleting a channel's agent tells the team at once", async () => {
    const channelId = await newChannel("deleted-live");
    const agentId = await me.assistant();
    expect((await me.link(channelId, { agentId, handle: "ana", follow: false })).status).toBe(200);
    const live = await runtime.dispatchFetch(new URL(`${team.base}/live?topics=1`, local), {
      headers: { cookie: team.cookie, origin, upgrade: "websocket" },
    });
    const hints: unknown[] = [];
    live.webSocket?.accept();
    live.webSocket?.addEventListener("message", (event) => hints.push(event.data));
    expect((await me.forget(agentId)).status).toBe(200);
    await until(async () => hints.includes("refresh"), "the live hint");
    live.webSocket?.close();
    expect((await guest.channel(channelId)).agent).toBeNull();
  });

  test("everyone sees that agents answer here, but only the owner is connected and no command can run", async () => {
    const people = [
      { person: me, cookie: team.cookie, connected: true },
      { person: guest, cookie: guestCookie, connected: false },
    ];
    for (const { person, cookie, connected } of people) {
      expect(await offered(cookie)).toEqual({ agentChat: true, boat: undefined });
      expect((await person.channel(team.generalChannelId)).connected).toBe(connected);
      const command = { id: crypto.randomUUID(), command: "printf hello", confirmed: true };
      expect((await post(`${team.base}/boat`, command, { cookie })).status).toBe(403);
    }
    expect(fake.calls).toEqual([]);
  });

  test("a member cannot start Codex, whatever their request claims", async () => {
    const channelId = await newChannel("member");
    const target = await published(channelId, false);
    const shared = { kind: "private", agentId: await me.assistant() };
    const own = { kind: "private", agentId: await guest.assistant() };
    const before = await turnCount();
    for (const [to, text] of [
      [target, "@ana hello"],
      [shared, "Hello"],
      [own, "Hello"],
    ] as const)
      expect(await errorOf(await guest.ask(to, text))).toEqual([403, "agent_chat.disconnected"]);
    const db = await runtime.getD1Database("DB");
    const userId = await db.prepare(`SELECT id FROM "user" WHERE email = 'nilo@example.com'`).first<string>("id");
    for (const claim of [{ userId }, { role: "owner" }, { key: connection.key }]) {
      expect((await guest.ask(target, "@ana hello", undefined, { confirmed: true, ...claim })).status).toBe(400);
      expect((await guest.ask({ ...target, ...claim }, "@ana hello")).status).toBe(400);
    }
    expect(await turnCount()).toBe(before);
    expect((await guest.say(channelId, "@ana hello")).status).toBe(201);
    await sweep();
    expect((await me.messages(channelId)).map(({ text, agentName }) => [text, agentName])).toEqual([
      ["@ana hello", undefined],
    ]);
    expect(await turnCount()).toBe(before);
    expect(fake.calls).toEqual([]);
  });

  test("a waiting request of a member never reaches Boat", async () => {
    const agentId = await guest.assistant();
    await lost(agentId, Date.now(), null);
    await sweep();
    await freed();
    expect((await guest.history(agentId)).map((turn) => turn.status)).toEqual(["failed"]);
    expect(fake.calls).toEqual([]);
  });

  describe("when the owner is no longer the configured one", () => {
    const rename = async (from: string, to: string) =>
      (await runtime.getD1Database("DB")).prepare(`UPDATE "user" SET email = ? WHERE email = ?`).bind(to, from).run();
    const depose = () => rename("nilo@example.com", "former@example.com");
    const restore = () => rename("former@example.com", "nilo@example.com");
    afterEach(restore);

    test("a waiting request and a new one never reach Boat", async () => {
      const agentId = await me.assistant();
      await lost(agentId, Date.now(), null);
      await depose();
      expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(404);
      await sweep();
      await freed();
      await restore();
      expect((await me.history(agentId)).map((turn) => turn.status)).toEqual(["failed"]);
      expect(fake.calls).toEqual([]);
    });

    test("a running request posts no reply, and its VM is still deleted", async () => {
      const channelId = await newChannel("deposed");
      const target = await published(channelId, false);
      expect((await me.ask(target, "@ana hello")).status).toBe(202);
      await until(async () => fake.prompts.length === 1, "the prompt");
      await depose();
      await freed();
      await restore();
      expect((await me.channel(channelId)).latest).toMatchObject({ status: "failed", reply: null });
      expect((await me.messages(channelId)).map((message) => message.text)).toEqual(["@ana hello"]);
      expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([1, 1, 1]);
    });

    test.each([
      ["environment", "/environments", { reason: "disconnected" }, [0, 0, 0]],
      ["VM's network", "/network", { reason: "start", stage: "revalidation", cause: "withdrawn" }, [1, 0, 1]],
    ])("a request whose %s is being checked sends no prompt and leaves no VM", async (_, path, why, counts) => {
      const channelId = await newChannel(`deposed-${path.slice(1)}`);
      const target = await published(channelId, false);
      fake.gate = {
        matches: ({ url }) => new URL(url).pathname.endsWith(path),
        answer: () => depose().then(() => null),
      };
      expect((await me.ask(target, "@ana hello")).status).toBe(202);
      await freed();
      await restore();
      expect(await failure()).toEqual({ event: "agent_chat.failed", ...why });
      expect((await me.channel(channelId)).latest).toMatchObject({ status: "failed", reply: null });
      expect((await me.messages(channelId)).map((message) => message.text)).toEqual(["@ana hello"]);
      expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual(counts);
    });
  });

  test("racing requests reserve one slot, save one message, and start one VM", async () => {
    const channelId = await newChannel("races");
    const target = await published(channelId, false);
    const id = crypto.randomUUID();
    const same = await Promise.all([1, 2, 3].map(() => me.ask(target, "@ana hello", id)));
    expect(same.map((response) => response.status).sort()).toEqual([200, 200, 202]);
    await me.ended(async () => (await me.channel(channelId)).latest);
    await freed();
    const different = await Promise.all([1, 2, 3].map((n) => me.ask(target, `@ana question ${n}`)));
    expect(different.map((response) => response.status).sort()).toEqual([202, 409, 409]);
    await me.ended(async () => (await me.channel(channelId)).latest);
    await freed();
    const messages = await me.messages(channelId);
    expect(messages.filter((message) => message.agentName)).toHaveLength(2);
    expect(messages).toHaveLength(4);
    expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([2, 2, 2]);
    const [first] = messages;
    const taken = await guest.say(channelId, "ordinary");
    const { message } = z.object({ message: z.object({ id: z.uuid() }) }).parse(await taken.json());
    expect(await errorOf(await me.ask(target, "@ana hello", message.id))).toEqual([409, "agent_chat.conflict"]);
    expect(first?.id).toBe(id);
  });

  test.each([
    ["its environment is refused", ["GET /api/v1/environments"], 403, "environment"],
    ["its environment cannot be checked", ["GET /api/v1/environments"], 503, "environment"],
    ["Boat refuses its VM", ["GET /api/v1/environments", "POST /api/v1/sandboxes"], 402, "creation"],
  ])("when %s, the turn fails and the person can ask again at once", async (_, expected, status, stage) => {
    const agentId = await me.assistant();
    const target = { kind: "private", agentId };
    fake.gate = {
      matches: ({ method, url }) => `${method} ${new URL(url).pathname}` === expected.at(-1),
      answer: async () => new Response(connection.key, { status }),
    };
    expect((await me.ask(target, "Hello")).status).toBe(202);
    expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "failed" });
    await freed();
    // No VM can exist, so nothing is looked up, deleted, or sent.
    expect(fake.calls).toEqual(expected);
    expect(await failure()).toEqual({
      event: "agent_chat.failed",
      reason: "start",
      stage,
      cause: "status",
      httpStatus: status,
    });
    fake.gate = null;
    expect((await me.ask(target, "Again")).status).toBe(202);
    expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "done", reply });
    await freed();
    expect([fake.prompts.length, fake.deleted()]).toEqual([1, 1]);
  });

  describe("while the VM's network is checked", () => {
    const network = (change: () => object | null) => {
      fake.gate = {
        matches: ({ url }) => new URL(url).pathname.endsWith("/network"),
        answer: async (request) => {
          const values = change();
          const healthy = z.looseObject({ network: z.looseObject({}) });
          const body = healthy.parse(await (await fake.respond(request)).json());
          return values && Response.json({ ...body, network: { ...body.network, ...values } });
        },
      };
    };

    test("a policy that takes more than 5 seconds to be enforced still gets an answer", async () => {
      const agentId = await me.assistant();
      let first = 0;
      network(() => {
        first ||= Date.now();
        return Date.now() - first < 5500 ? { status: "pending" } : null;
      });
      expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(202);
      expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "done", reply });
      await freed();
      expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([1, 1, 1]);
    });

    test("an open one gets no prompt, its VM is deleted, and the log names only the wrong field", async () => {
      const agentId = await me.assistant();
      network(() => ({ mode: "private words", "private words": connection.key }));
      expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(202);
      expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "failed" });
      await freed();
      expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([1, 0, 1]);
      expect(await failure()).toEqual({
        event: "agent_chat.failed",
        reason: "start",
        stage: "network",
        cause: "invalid",
        httpStatus: 200,
        fields: ["network.mode"],
      });
    });
  });

  test("a step that Boat never answers is told from one it refuses", async () => {
    const agentId = await me.assistant();
    fake.gate = { matches: () => true, answer: () => Bun.sleep(5000).then(() => null) };
    expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(202);
    await freed();
    expect(await failure()).toEqual({
      event: "agent_chat.failed",
      reason: "start",
      stage: "environment",
      cause: "timeout",
    });
    expect(fake.calls).toHaveLength(1);
  });

  test("a waiting request that is too old to be answered in time starts no VM", async () => {
    const agentId = await me.assistant();
    await lost(agentId, Date.now() - 90_000, null);
    await sweep();
    await freed();
    expect(await failure()).toEqual({ event: "agent_chat.failed", reason: "timeout" });
    expect(fake.calls).toEqual([]);
  });

  test("an unclear answer to the VM's creation keeps the slot until no VM can appear", async () => {
    const agentId = await me.assistant();
    const target = { kind: "private", agentId };
    fake.gate = {
      matches: ({ method }) => method === "POST",
      answer: async () => new Response(null, { status: 503 }),
    };
    expect((await me.ask(target, "Hello")).status).toBe(202);
    expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "failed" });
    await until(async () => fake.calls.includes("GET /api/v1/sandboxes"), "the lookup");
    expect(await errorOf(await me.ask(target, "Again"))).toEqual([409, "agent_chat.busy"]);
    const db = await runtime.getD1Database("DB");
    await db.prepare("UPDATE agent_turns SET started_at = started_at - 180000 WHERE active = 1").run();
    await sweep();
    await freed();
    expect([fake.created(), fake.prompts.length]).toEqual([1, 0]);
  });

  test.each(["deleted", "late"])("a request that is %s once its environment is checked starts no VM", async (how) => {
    const agentId = await me.assistant();
    let release = () => {};
    const blocked = new Promise<null>((resolve) => {
      release = () => resolve(null);
    });
    fake.gate = { matches: () => true, answer: () => blocked };
    expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(202);
    await until(async () => fake.calls.length === 1, "the environment check");
    if (how === "deleted") expect((await me.forget(agentId)).status).toBe(200);
    else
      await (await runtime.getD1Database("DB"))
        .prepare("UPDATE agent_turns SET created_at = created_at - 90000 WHERE active = 1")
        .run();
    release();
    await freed();
    expect(fake.calls).toEqual(["GET /api/v1/environments"]);
  });

  test("a turn that Codex could not finish fails at the first status that says so", async () => {
    const agentId = await me.assistant();
    fake.gate = {
      matches: ({ url }) => new URL(url).pathname.includes("/prompts/"),
      answer: async (request) => {
        const body = z.looseObject({ promptRun: z.looseObject({}) }).parse(await (await fake.respond(request)).json());
        return Response.json({ ...body, promptRun: { ...body.promptRun, status: "failed" } });
      },
    };
    expect((await me.ask({ kind: "private", agentId }, "Hello")).status).toBe(202);
    expect(await me.ended(async () => (await me.history(agentId)).at(-1))).toMatchObject({ status: "failed" });
    await freed();
    expect(fake.calls.filter((call) => call.includes("/prompts/"))).toHaveLength(1);
    expect([fake.prompts.length, fake.deleted()]).toEqual([1, 1]);
  });

  test("a refused prompt fails the turn, and frees the slot only once Boat confirms", async () => {
    const agentId = await me.assistant();
    const target = { kind: "private", agentId };
    fake.gate = {
      matches: (request) => request.method === "DELETE" || new URL(request.url).pathname.includes("/prompt"),
      answer: async () => new Response(connection.key, { status: 402 }),
    };
    expect((await me.ask(target, "Hello")).status).toBe(202);
    const turn = await me.ended(async () => (await me.history(agentId)).at(-1));
    expect(turn).toMatchObject({ status: "failed", reply: null });
    await until(async () => fake.deleted() > 0, "the first cleanup");
    expect(await errorOf(await me.ask(target, "Again"))).toEqual([409, "agent_chat.busy"]);
    fake.gate = null;
    await sweep();
    await freed();
    expect([fake.created(), fake.prompts.length]).toEqual([1, 0]);
  });

  test("the schedule ends requests that were cut off, without a second VM or prompt", async () => {
    const agentId = await me.assistant();
    await lost(agentId, Date.now() - 200_000, null);
    await sweep();
    await freed();
    expect(fake.calls).toEqual([]);

    // The create request went out, but its answer never came back. An empty lookup does not prove there is no VM.
    const runId = await lost(agentId, Date.now() - 5000, Date.now() - 4000);
    await sweep();
    await until(async () => fake.calls.includes("GET /api/v1/sandboxes"), "the lookup");
    expect(await errorOf(await me.ask({ kind: "private", agentId }, "Hello"))).toEqual([409, "agent_chat.busy"]);
    const body = { type: "small", environment: "chat", visibility: "private", snapshots: false, monitoring: false };
    const late = await fake.respond(
      new Outbound("https://boat.dev/api/v1/sandboxes", {
        method: "POST",
        headers: { authorization: `Bearer ${connection.key}`, "idempotency-key": runId },
        body: JSON.stringify({ ...body, ttlSeconds: 120, failFast: true, labels: { agentes: runId } }),
      }),
    );
    expect(late.status).toBe(202);
    await sweep();
    await freed();
    expect((await me.history(agentId)).map((turn) => turn.status)).toEqual(["failed", "failed"]);
    expect([fake.created(), fake.prompts.length, fake.deleted()]).toEqual([0, 0, 1]);
  });

  test("the thirty-first request of a UTC day is refused, and yesterday's do not count", async () => {
    const db = await runtime.getD1Database("DB");
    const agentId = await me.assistant();
    const fill = (at: number) =>
      db
        .prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30)
          INSERT INTO agent_turns (run_id, org_id, user_id, id, agent_id, text, created_at, status, active)
          SELECT ? || i, org_id, user_id, ? || i, id, 'Past', ?, 'failed', 0 FROM n, assistants WHERE assistants.id = ?`)
        .bind(crypto.randomUUID(), crypto.randomUUID(), at, agentId)
        .run();
    await db.prepare("UPDATE agent_turns SET created_at = 0").run();
    const midnight = new Date().setUTCHours(0, 0, 0, 0);
    await fill(midnight - 1);
    const target = { kind: "private", agentId };
    expect((await me.ask(target, "Hello")).status).toBe(202);
    await freed();
    await fill(midnight);
    expect(await errorOf(await me.ask(target, "One more"))).toEqual([429, "agent_chat.limit"]);
  });
});
