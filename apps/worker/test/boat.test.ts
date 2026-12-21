import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Request as Outbound, Response } from "miniflare";
import { z } from "zod";
import { get, joinTeam, makeTeam, post, runtime, setup } from "./runtime";

const key = "offline-test-only";
const sandbox = "bx_23456789";
const api = "https://boat.dev/api/v1/sandboxes";
const submit = () => ({ id: crypto.randomUUID(), command: "printf hello", confirmed: true });

for (const config of [{ enabled: false, key }, { enabled: true }]) {
  describe(config.enabled ? "without a Boat key" : "with Boat disabled", () => {
    let calls = 0;
    setup(undefined, {
      ...config,
      outbound: async () => {
        calls++;
        return new Response(null, { status: 403 });
      },
    });
    test("rejects confirmed requests without provisioning", async () => {
      const { cookie, base } = await makeTeam();
      expect(await (await get(`${base}/boat`, cookie)).json()).toEqual({ enabled: false, jobs: [] });
      expect((await post(`${base}/boat`, submit(), { cookie })).status).toBe(403);
      expect(calls).toBe(0);
    });
  });
}

const listing = z.strictObject({
  enabled: z.literal(true),
  jobs: z.array(
    z.strictObject({
      id: z.uuid(),
      status: z.string(),
      command: z.string(),
      output: z.string(),
      createdAt: z.number(),
    }),
  ),
});

function hold(reply: () => Promise<Response>) {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, respond: () => blocked.then(reply) };
}

function provider() {
  const calls: Outbound[] = [];
  const fake = {
    calls,
    create: async () =>
      Response.json(
        {
          ok: true,
          type: "sandbox.created",
          ttlSeconds: 120,
          sandbox: {
            id: sandbox,
            archiveAfter: new Date(Date.now() + 120_000).toISOString(),
            monitoring: false,
            snapshots: false,
          },
        },
        { status: 202 },
      ),
    network: { mode: "deny", inbound: "boat-only", inboundAllow: [], status: "enforced", apiBound: true },
    command: async () =>
      Response.json({
        ok: true,
        type: "command.finished",
        success: true,
        exitCode: 0,
        timedOut: false,
        stdout: "hello",
        stderr: "",
      }),
    remove: () => new Response(null, { status: 202 }),
    lookup: (label: string | null) =>
      Response.json({
        ok: true,
        type: "sandbox.list",
        sandboxes: [{ id: sandbox, labels: { agentes: label?.slice("agentes=".length) } }],
      }),
    outbound: async (req: Outbound): Promise<Response> => {
      calls.push(req);
      const { origin, pathname, searchParams } = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${key}` || req.headers.has("cookie"))
        return new Response(null, { status: 401 });
      switch (`${req.method} ${origin}${pathname}`) {
        case `POST ${api}`:
          return fake.create();
        case `GET ${api}`:
          return fake.lookup(searchParams.get("label"));
        case `GET ${api}/${sandbox}/network`:
          return Response.json({ ok: true, type: "network.info", network: fake.network });
        case `POST ${api}/${sandbox}/commands`:
          return fake.command();
        case `DELETE ${api}/${sandbox}`:
          if (req.headers.get("x-ascii-confirm-delete") === sandbox) return fake.remove();
      }
      return new Response(null, { status: 400 });
    },
  };
  return fake;
}

async function waitForJob(path: string, cookie: string, id: string, status: string) {
  const deadline = Date.now() + 3000;
  let seen: string | undefined;
  do {
    const list = listing.parse(await (await get(path, cookie)).json());
    const job = list.jobs.find((job) => job.id === id);
    if (job?.status === status) return job;
    seen = job?.status;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  throw new Error(`Expected ${status}, saw ${seen}`);
}

describe("owner-approved standard networking", () => {
  const fake = provider();
  setup(undefined, { enabled: true, key, network: "standard", outbound: fake.outbound });

  test("only the owner can list, cancel, or run, with explicit network consent on each submission", async () => {
    const team = await makeTeam();
    const { cookie, base } = team;
    const path = `${base}/boat`;
    const guest = await joinTeam(team, "lia@example.com");
    const input = submit();
    const approved = { ...input, network: "standard" };
    expect((await get(path, guest)).status).toBe(403);
    expect((await post(path, approved, { cookie: guest })).status).toBe(403);
    expect((await post(`${path}/${input.id}/cancel`, {}, { cookie: guest })).status).toBe(403);
    expect((await post(path, input, { cookie })).status).toBe(400);
    expect((await post(path, { ...input, network: "deny" }, { cookie })).status).toBe(400);
    expect(fake.calls).toEqual([]);
    expect((await post(path, approved, { cookie })).status).toBe(202);
    expect((await waitForJob(path, cookie, input.id, "succeeded")).output).toBe("hello");
    expect((await post(path, submit(), { cookie })).status).toBe(400);
    expect(fake.calls.map((req) => `${req.method} ${req.url}`)).toEqual([
      `POST ${api}`,
      `POST ${api}/${sandbox}/commands`,
      `DELETE ${api}/${sandbox}`,
    ]);
    expect(await fake.calls[0]?.json()).toEqual({
      type: "small",
      ttlSeconds: 120,
      visibility: "private",
      noEnv: true,
      snapshots: false,
      monitoring: false,
      labels: { agentes: fake.calls[0]?.headers.get("idempotency-key") },
      failFast: true,
    });
  });
});

describe("private Boat tasks", () => {
  let fake = provider();
  setup(undefined, { enabled: true, key, outbound: (request) => fake.outbound(request) });
  let team: Awaited<ReturnType<typeof makeTeam>>;
  let cookie: string;
  let guest: string;
  let path: string;
  beforeAll(async () => {
    team = await makeTeam();
    cookie = team.cookie;
    guest = await joinTeam(team, "lia@example.com");
    path = `${team.base}/boat`;
  });
  beforeEach(() => {
    fake = provider();
  });
  const start = (input: object) => post(path, input, { cookie });
  const cancel = (id: string, session = cookie) => post(`${path}/${id}/cancel`, {}, { cookie: session });

  const waitFor = (id: string, status: string) => waitForJob(path, cookie, id, status);

  async function sweep(id: string, age = 60_000) {
    const db = await runtime.getD1Database("DB");
    await db
      .prepare("UPDATE boat_jobs SET created_at = ? WHERE id = ?")
      .bind(Date.now() - age, id)
      .run();
    await (await runtime.getWorker()).scheduled();
  }

  test("requires a member, the same origin and explicit confirmation for just one command", async () => {
    const input = submit();
    const before = await (await get(path, cookie)).json();
    expect((await post(path, input)).status).toBe(401);
    expect((await post(path, input, { cookie, origin: "https://other.example.com" })).status).toBe(403);
    expect((await post("/api/app/organizations/other/boat", input, { cookie })).status).toBe(404);
    for (const change of [
      { id: "bad" },
      { command: " " },
      { command: "x".repeat(2001) },
      { command: "a\0b" },
      { confirmed: false },
      { confirmed: undefined },
      { env: {} },
      { network: "standard" },
      { url: "https://example.com" },
    ]) {
      expect((await start({ ...input, ...change })).status).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    expect(await (await get(path, cookie)).json()).toEqual(before);
  });

  test("concurrent retries run once in a fresh private VM, then delete it and keep the result private", async () => {
    const input = submit();
    const guestView = await (await get(path, guest)).json();
    const responses = await Promise.all([start(input), start(input)]);
    for (const response of responses) {
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ id: input.id });
    }
    expect(await waitFor(input.id, "succeeded")).toMatchObject({ command: input.command, output: "hello" });
    expect((await start(input)).status).toBe(202);
    expect((await start({ ...input, command: "echo changed" })).status).toBe(409);
    expect(await (await get(path, guest)).json()).toEqual(guestView);
    expect(fake.calls.map((req) => `${req.method} ${req.url}`)).toEqual([
      `POST ${api}`,
      `GET ${api}/${sandbox}/network?include=inboundAllow`,
      `POST ${api}/${sandbox}/commands`,
      `DELETE ${api}/${sandbox}`,
    ]);
    const [create, , command] = fake.calls;
    const runId = z.uuid().parse(create?.headers.get("idempotency-key"));
    expect(runId).not.toBe(input.id);
    expect(await create?.json()).toEqual({
      type: "small",
      ttlSeconds: 120,
      visibility: "private",
      noEnv: true,
      snapshots: false,
      monitoring: false,
      network: { mode: "deny", inbound: "boat-only", inboundAllow: [] },
      labels: { agentes: runId },
      failFast: true,
    });
    expect(await command?.json()).toEqual({ command: input.command, timeoutSeconds: 10 });
  });

  test("a cancelled start cannot dispatch a command when creation finishes late", async () => {
    const input = submit();
    const { release, respond } = hold(fake.create);
    fake.create = respond;
    try {
      expect((await start(input)).status).toBe(202);
      expect((await start(submit())).status).toBe(409);
      expect((await cancel(input.id, guest)).status).toBe(404);
      expect((await cancel(input.id)).status).toBe(200);
      expect((await start(submit())).status).toBe(409);
    } finally {
      release();
    }
    await waitFor(input.id, "cancelled");
    expect(fake.calls.filter((req) => req.method === "POST")).toHaveLength(1);
    expect(fake.calls.filter((req) => req.method === "DELETE")).toHaveLength(1);
  });

  test("cancelling a running job deletes the sandbox without waiting for the command", async () => {
    const input = submit();
    const { release, respond } = hold(fake.command);
    fake.command = respond;
    try {
      expect((await start(input)).status).toBe(202);
      await waitFor(input.id, "running");
      expect((await cancel(input.id)).status).toBe(200);
      expect((await waitFor(input.id, "cancelled")).output).toBe("");
      expect(fake.calls.at(-1)?.method).toBe("DELETE");
    } finally {
      release();
    }
    expect((await start(input)).status).toBe(202);
    expect((await waitFor(input.id, "cancelled")).output).toBe("");
  });

  test("an ineligible plan never falls back to standard networking", async () => {
    fake.create = async () => Response.json({ ok: false, code: "plan_required" }, { status: 403 });
    const input = submit();
    expect((await start(input)).status).toBe(202);
    await waitFor(input.id, "failed");
    expect((await start(input)).status).toBe(202);
    expect(fake.calls).toHaveLength(1);
    expect(await fake.calls[0]?.json()).toMatchObject({ network: { mode: "deny", inbound: "boat-only" } });
  });

  test("deletes a sandbox that did not confirm auto-stop without running a command", async () => {
    const reply = fake.create;
    fake.create = async () => {
      const body = z.looseObject({}).parse(await (await reply()).json());
      return Response.json({ ...body, ttlSeconds: null }, { status: 202 });
    };
    const input = submit();
    expect((await start(input)).status).toBe(202);
    await waitFor(input.id, "failed");
    expect(fake.calls.map((req) => req.method)).toEqual(["POST", "DELETE"]);
  });

  test("refuses execution without host-enforced isolation", async () => {
    fake.network.mode = "open";
    const input = submit();
    expect((await start(input)).status).toBe(202);
    await waitFor(input.id, "failed");
    expect(fake.calls.map((req) => req.method)).toEqual(["POST", "GET", "DELETE"]);
  });

  test("a lost create reply reserves the slot until cron identifies and deletes that exact sandbox", async () => {
    const input = submit();
    fake.create = async () => new Response(null, { status: 502 });
    const lookup = fake.lookup;
    fake.lookup = () => lookup("agentes=unrelated");
    expect((await start(input)).status).toBe(202);
    await waitFor(input.id, "stopping");
    expect((await start(submit())).status).toBe(409);
    expect(fake.calls.map((req) => req.method)).toEqual(["POST", "GET"]);
    const [create, find] = fake.calls;
    expect(find?.url).toBe(`${api}?label=agentes%3D${create?.headers.get("idempotency-key")}`);
    fake.lookup = lookup;
    await sweep(input.id);
    await waitFor(input.id, "failed");
    expect(fake.calls.map((req) => req.method)).toEqual(["POST", "GET", "GET", "DELETE"]);
  });

  test("cron retries a failed deletion, never an ambiguous command or its error body", async () => {
    fake.command = async () => Response.json({ message: key }, { status: 502 });
    const remove = fake.remove;
    fake.remove = () => new Response(null, { status: 503 });
    const input = submit();
    expect((await start(input)).status).toBe(202);
    await waitFor(input.id, "stopping");
    expect((await start(submit())).status).toBe(409);
    await sweep(input.id, 300_000);
    expect((await start(submit())).status).toBe(409);
    fake.remove = remove;
    await sweep(input.id, 600_000);
    expect((await waitFor(input.id, "failed")).output).toBe("");
    expect(fake.calls.map((req) => req.method)).toEqual(["POST", "GET", "POST", "DELETE", "DELETE", "DELETE"]);
  });

  test("all three seats can hold one reservation each while Boat starts their VMs", async () => {
    const third = await joinTeam(team, "tati@example.com");
    const mine = submit();
    const seats = [
      { session: cookie, input: mine },
      { session: guest, input: submit() },
      { session: third, input: submit() },
    ];
    const { release, respond } = hold(async () => new Response(null, { status: 429 }));
    fake.create = respond;
    try {
      const starts = await Promise.all(seats.map(({ session, input }) => post(path, input, { cookie: session })));
      expect(starts.map((response) => response.status)).toEqual([202, 202, 202]);
      expect((await start(submit())).status).toBe(409);
      expect((await start(mine)).status).toBe(202);
    } finally {
      release();
    }
    await Promise.all(seats.map(({ session, input }) => waitForJob(path, session, input.id, "failed")));
    expect(fake.calls).toHaveLength(3);
  });

  test("failed commands retain at most 8 KiB of UTF-8 output", async () => {
    fake.command = async () =>
      Response.json({
        ok: true,
        type: "command.finished",
        success: false,
        exitCode: 1,
        timedOut: false,
        stdout: "123",
        stderr: "💾".repeat(4096),
      });
    const input = submit();
    expect((await start(input)).status).toBe(202);
    expect((await waitFor(input.id, "failed")).output).toBe(`123\n${"💾".repeat(2047)}`);
  });
});
