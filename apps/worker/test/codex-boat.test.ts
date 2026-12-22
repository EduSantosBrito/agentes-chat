import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Request, Response } from "miniflare";
import { dedicatedEnvironment, readCodex, startCodex, stopCodex } from "../src/codex-boat";
import { connection, fakeCodex } from "./codex-fixture";

type Json = Record<string, unknown>;
const realFetch = globalThis.fetch;
const runId = "8f1c2b7a-3d4e-4f5a-9b0c-1d2e3f4a5b6c";
let calls: string[];
let prompts: string[];
let recorded: string[];
/** Replaces Boat's reply to one route. It gets the healthy reply. */
let change: Record<string, (healthy: Json) => Response | Json>;

beforeEach(() => {
  calls = [];
  prompts = [];
  recorded = [];
  change = {};
  const boat = fakeCodex((text) => prompts.push(text));
  const fake = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const { method = "GET", headers, body } = init;
    const path = new URL(url).pathname.replace("/api/v1", "");
    const route = `${method} ${path.replace(/bx_\w+/, "ID").replace(/prompt_.+/, "PROMPT")}`;
    calls.push(route);
    const reply = await boat(
      new Request(url, { method, headers: headers as Record<string, string>, body: body as string | undefined }),
    );
    const changed = change[route]?.((await reply.clone().json()) as Json);
    if (!changed) return reply;
    return changed instanceof Response ? changed : Response.json(changed, { status: reply.status });
  };
  globalThis.fetch = fake as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const record = async (id: string) => {
  recorded.push(id);
};
const begin = async (to = connection, save = record, confirm = async () => {}) =>
  startCodex(to, await dedicatedEnvironment(to), runId, "Say hello", save, confirm);
const start = async (to = connection) => {
  const ref = await begin(to);
  if (ref === "refused") throw new Error("Boat refused the sandbox");
  return ref;
};
const stop = (sandboxId: string | null, age = 0) =>
  stopCodex(connection, { runId, sandboxId, createdAt: Date.now() - age });
const inside = (field: string, values: Json) => (healthy: Json) => ({
  ...healthy,
  [field]: { ...(healthy[field] as Json), ...values },
});
const environment = (values: Json) => (healthy: Json) => ({
  ...healthy,
  environments: (healthy.environments as Json[]).map((entry) => ({ ...entry, ...values })),
});

test("one turn runs in its own sandbox and leaves nothing behind", async () => {
  const ref = await start();
  expect(prompts).toEqual(["Say hello"]);
  expect(recorded).toEqual([ref.sandboxId]);
  expect(await readCodex(connection, ref)).toEqual({ status: "done", text: "Codex test reply" });
  expect(await stop(ref.sandboxId)).toBe(true);
  expect(calls).toEqual([
    "GET /environments",
    "POST /sandboxes",
    "GET /sandboxes/ID",
    "GET /sandboxes/ID/network",
    "POST /sandboxes/ID/prompt",
    "GET /sandboxes/ID/prompts/PROMPT",
    "GET /sandboxes/ID/events",
    "DELETE /sandboxes/ID",
  ]);
});

describe("before paying for a sandbox", () => {
  for (const [name, values] of Object.entries({
    "passes the owner's own data": { safeForThirdParties: false },
    "does not proxy AI credentials": { proxyAiCredentials: false },
    "uses the default profile": { credentialProfileId: null },
    "uses another profile": { credentialProfileId: "cp_87654321" },
    "holds variables": { envContents: "TOKEN=example" },
    "holds secret files": { secretFiles: [{ path: ".env", contents: "" }] },
    "holds repositories": { selectedRepositories: [{ id: 1 }] },
    "sets no network policy": { network: null },
    "does not say its network policy": { network: undefined },
    "reaches the internet": { network: { mode: "open", inbound: "boat-only", inboundAllow: [] } },
    "reaches some sites": {
      network: { mode: "allow", allow: ["example.com"], inbound: "boat-only", inboundAllow: [] },
    },
    "accepts connections": { network: { mode: "deny", inbound: "open", inboundAllow: [] } },
    "accepts one address": { network: { mode: "deny", inbound: "boat-only", inboundAllow: ["192.0.43.7"] } },
    "does not list who connects": { network: { mode: "deny", inbound: "boat-only" } },
    "has no known version": { latestVersionId: null },
    "has another id": { id: "env_87654321" },
  })) {
    test(`refuses an environment that ${name}`, async () => {
      change["GET /environments"] = environment(values);
      await expect(start()).rejects.toThrow();
      expect(calls).toEqual(["GET /environments"]);
    });
  }

  test("refuses a connection without a profile, even when the environment names none", async () => {
    change["GET /environments"] = environment({ credentialProfileId: "" });
    await expect(start({ ...connection, profile: "" })).rejects.toThrow();
    expect(calls).toEqual(["GET /environments"]);
  });
});

describe("before the prompt", () => {
  for (const [name, values] of Object.entries({
    "is in another environment": { environmentId: "env_87654321" },
    "is on another environment version": { environmentVersion: 4 },
    "holds its creator's logins": { holdsCreatorLogins: true },
    "does not say whether it holds logins": { holdsCreatorLogins: undefined },
    "is shared": { visibility: "shared" },
    "keeps snapshots": { snapshots: true },
    "never stops by itself": { archiveAfter: null },
    "stops too late": { archiveAfter: new Date(Date.now() + 3_600_000).toISOString() },
    "belongs to another run": { labels: { agentes: "other" } },
    failed: { state: "error" },
  })) {
    test(`refuses a sandbox that ${name}, after recording it for deletion`, async () => {
      change["GET /sandboxes/ID"] = inside("sandbox", values);
      await expect(start()).rejects.toThrow();
      expect(prompts).toEqual([]);
      expect(recorded).toHaveLength(1);
      expect(await stop(recorded[0] ?? null)).toBe(true);
    });
  }

  for (const [name, values] of Object.entries({
    "has no enforced policy": { status: "none" },
    "reaches the internet": { mode: "open" },
    "accepts connections": { inbound: "open" },
    "accepts one address": { inboundAllow: ["192.0.43.7"] },
    "does not list who connects": { inboundAllow: undefined },
    "can use another Boat key": { apiBound: false },
  })) {
    test(`refuses a sandbox that ${name}, after recording it for deletion`, async () => {
      change["GET /sandboxes/ID/network"] = inside("network", values);
      await expect(start()).rejects.toThrow("network isolation");
      expect(prompts).toEqual([]);
      expect(recorded).toHaveLength(1);
    });
  }

  test("refuses a sandbox whose policy cannot be read", async () => {
    change["GET /sandboxes/ID/network"] = () => new Response("{", { status: 200 });
    await expect(start()).rejects.toThrow("network isolation");
    expect(prompts).toEqual([]);
  });

  test("waits for the policy to be enforced, but not forever", async () => {
    let polls = 0;
    const pending = inside("network", { status: "pending" });
    change["GET /sandboxes/ID/network"] = (healthy) => (polls++ ? healthy : pending(healthy));
    await start();
    expect(polls).toBe(2);
    expect(prompts).toHaveLength(1);

    change["GET /sandboxes/ID/network"] = (healthy) => {
      setSystemTime(new Date(Date.now() + 6000));
      return pending(healthy);
    };
    await expect(start()).rejects.toThrow("network isolation");
    expect(prompts).toHaveLength(1);
  });

  test("asks for the last confirmation once every check has passed, and sends nothing when it throws", async () => {
    let before: string[] = [];
    const withdrawn = begin(connection, record, async () => {
      before = [...calls];
      throw new Error("withdrawn");
    });
    await expect(withdrawn).rejects.toThrow("withdrawn");
    expect(before.at(-1)).toBe("GET /sandboxes/ID/network");
    expect(calls).toEqual(before);
    expect(prompts).toEqual([]);

    await begin(connection, record, async () => expect(prompts).toEqual([]));
    expect(prompts).toEqual(["Say hello"]);
  });

  test("waits for a sandbox that is still starting", async () => {
    let polls = 0;
    change["GET /sandboxes/ID"] = (healthy) =>
      polls++ ? healthy : { ok: true, sandbox: { id: recorded[0], state: "provisioning" } };
    await start();
    expect(polls).toBe(2);
    expect(prompts).toHaveLength(1);
  });

  test("sends nothing when the run was withdrawn while its sandbox was created", async () => {
    const withdrawn = begin(connection, async () => {
      throw new Error("withdrawn");
    });
    await expect(withdrawn).rejects.toThrow("withdrawn");
    expect(calls.at(-1)).toBe("POST /sandboxes");
  });
});

describe("failures", () => {
  test("tell a refused creation from one that may still have made a sandbox", async () => {
    for (const status of [400, 401, 402, 403, 429]) {
      change["POST /sandboxes"] = () => new Response("{", { status });
      expect(await begin()).toBe("refused");
    }
    for (const status of [200, 302, 404, 408, 409, 500, 503]) {
      change["POST /sandboxes"] = () => new Response("{", { status });
      await expect(begin()).rejects.toThrow("Boat did not confirm: sandbox creation");
    }
    change["POST /sandboxes"] = () => {
      throw new Error("connection lost");
    };
    await expect(begin()).rejects.toThrow("Boat did not confirm: sandbox creation");
    expect(recorded).toEqual([]);
    expect(prompts).toEqual([]);
  });

  test("never repeat a paid request or what Boat said", async () => {
    for (const route of ["POST /sandboxes", "POST /sandboxes/ID/prompt"]) {
      calls = [];
      change = { [route]: () => Response.json({ message: `${connection.key} Say hello` }, { status: 502 }) };
      const error = await start().catch((error: unknown) => error);
      expect(String(error)).toStartWith("Error: Boat did not confirm");
      expect(String(error)).not.toContain(connection.key);
      expect(calls.filter((call) => call === route)).toHaveLength(1);
    }
  });

  test("cover redirects, broken JSON and oversized replies", async () => {
    for (const reply of [
      new Response(null, { status: 302, headers: { location: "https://example.com" } }),
      new Response("{"),
      new Response(`{"pad":"${"x".repeat(300 * 1024)}"}`),
    ]) {
      change["GET /environments"] = () => reply;
      await expect(start()).rejects.toThrow("Boat did not confirm: environment");
    }
  });

  test("cover a prompt that Boat gave to another harness", async () => {
    change["POST /sandboxes/ID/prompt"] = (healthy) => ({ ...healthy, provider: "claude-code" });
    await expect(start()).rejects.toThrow("Boat did not confirm: prompt");
  });
});

describe("reading a turn", () => {
  const status = "GET /sandboxes/ID/prompts/PROMPT";
  const list = "GET /sandboxes/ID/events";
  const reply = (...events: Json[]) => {
    change[list] = (healthy) => {
      const [first] = healthy.events as Json[];
      return { ...healthy, events: events.map((event) => ({ ...first, ...event })) };
    };
  };

  test("waits while Codex works and says when Codex failed", async () => {
    const ref = await start();
    for (const state of ["sending", "queued", "running"]) {
      change[status] = inside("promptRun", { status: state, done: false });
      expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    }
    for (const state of ["failed", "interrupted"]) {
      change[status] = inside("promptRun", { status: state });
      expect(await readCodex(connection, ref)).toEqual({ status: "failed" });
    }
    expect(calls).not.toContain(list);
  });

  test("refuses the status or the text of another conversation", async () => {
    const ref = await start();
    change[status] = inside("promptRun", { conversationId: runId });
    await expect(readCodex(connection, ref)).rejects.toThrow("another prompt");
    change = {};
    reply({ conversationId: runId });
    await expect(readCodex(connection, ref)).rejects.toThrow("another conversation");
  });

  test("returns only the text after the last tool call", async () => {
    const ref = await start();
    const commentary = { timestamp: 1, data: { content: "Let me look." } };
    const tool = { timestamp: 2, data: { content: "", tools: [{ use: { id: "1", name: "Bash" } }] } };
    reply(tool, commentary);
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    reply({ timestamp: 3, data: { content: "Do", is_streaming: true } }, tool, commentary);
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    reply({ timestamp: 3, data: { content: "Done." } }, tool, commentary);
    expect(await readCodex(connection, ref)).toEqual({ status: "done", text: "Done." });
  });

  test("skips blank text after the reply, unless Codex is still working", async () => {
    const ref = await start();
    const answer = { timestamp: 1, data: { content: "Done." } };
    reply({ timestamp: 2, data: { content: " \n" } }, answer);
    expect(await readCodex(connection, ref)).toEqual({ status: "done", text: "Done." });
    for (const working of [{ is_streaming: true }, { tools: [{ use: { id: "1", name: "Bash" } }] }]) {
      reply({ timestamp: 2, data: { content: " \n", ...working } }, answer);
      expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    }
  });

  test("never returns text that comes with a tool call", async () => {
    const ref = await start();
    const tools = [{ use: { id: "1", name: "Bash" } }];
    reply({ data: { content: "Let me look.", tools } });
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    reply({ data: { content: "Let me look." } }, { data: { content: "", tools } });
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
    reply({ timestamp: 2, data: { content: "", is_streaming: true } }, { timestamp: 1, data: { content: "Hm." } });
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
  });

  test("ignores reverted text and the text of another prompt", async () => {
    const ref = await start();
    reply({ taskId: "prompt_other" }, { data: { content: "Old", is_reverted: true } });
    expect(await readCodex(connection, ref)).toEqual({ status: "pending" });
  });
});

describe("stopping", () => {
  test("finds a sandbox whose creation reply was lost", async () => {
    change["POST /sandboxes"] = () => new Response(null, { status: 502 });
    await expect(start()).rejects.toThrow();
    expect(recorded).toEqual([]);
    expect(await stop(null)).toBe(true);
    expect(calls.slice(-2)).toEqual(["GET /sandboxes", "DELETE /sandboxes/ID"]);
  });

  test("keeps the slot while a creation could still appear", async () => {
    expect(await stop(null)).toBe(false);
    expect(await stop(null, 200_000)).toBe(true);
  });

  test("keeps the slot when Boat does not confirm, even after the time limit", async () => {
    const { sandboxId } = await start();
    change["DELETE /sandboxes/ID"] = () => new Response(null, { status: 503 });
    expect(await stop(sandboxId, 600_000)).toBe(false);
    change["GET /sandboxes"] = () => new Response(null, { status: 401 });
    expect(await stop(null, 600_000)).toBe(false);
    change["GET /sandboxes"] = (healthy) => {
      const [only] = healthy.sandboxes as Json[];
      return { ...healthy, sandboxes: [only, only] };
    };
    expect(await stop(null, 600_000)).toBe(false);
    expect(await stop("../environments", 600_000)).toBe(false);
  });
});
