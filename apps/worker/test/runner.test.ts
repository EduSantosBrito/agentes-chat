import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runner = join(import.meta.dir, "../scripts/runner.ts");
const dir = mkdtempSync(join(tmpdir(), "runner-"));
const code = "a".repeat(43);
const receipt = "b".repeat(43);
const input = "Summarize in one sentence.\n\nUse Portuguese.\n\nCoffee is ready.";
const output = "O café está pronto.\nObrigada!";
const claim = { agentName: "Lia", input, receipt, provider: "codex" };
const first = { name: "tiny:latest", model: "tiny:latest", size: 80 };
const model = { name: "small:latest", model: "small:latest", size: 100 };
const remote = [
  { ...model, name: "bad:cloud", model: "bad:cloud" },
  { ...model, name: "alias", model: "alias", remote_model: "large" },
  { ...model, name: "other", model: "other", remote_host: "https://example.com" },
];

beforeAll(async () => {
  for (const cli of ["codex", "claude"]) {
    await Bun.write(join(dir, cli), `#!${process.execPath}\nawait Bun.write('launched', 'yes')`, { mode: 0o700 });
  }
  // Keep the real Ollama port free even on a developer's machine with a running model.
  await Bun.write(
    join(dir, "loopback.js"),
    `
    const request = fetch;
    globalThis.fetch = (url, init) => {
      const target = new URL(url);
      if (target.origin === "http://127.0.0.1:11434") return request(Bun.argv[2] + "/local" + target.pathname + target.search, init);
      if (target.origin !== Bun.argv[2]) throw Error("Unexpected destination");
      return request(url, init);
    };
  `,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Step = [RegExp, string | ((match: RegExpMatchArray) => string)];
const pasteCode: Step = [/one-time code.*: /, `${code}\r`];
const approve: Step = [/Type (\d+).*: /, (m) => `${m[1]}\r`];
const choose: Step = [/model by number.*: /, "2\r"];
const paste: Step = [/Ctrl\+D: /, `${output.replaceAll("\n", "\r")}\x04`];
const decline: Step = [/Type \d+.*: /, "no\r"];

async function play(provider: string, steps: Step[], overrides: Record<string, Response> = {}) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const credentials: string[] = [];
  using app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname + url.search;
      calls.push({ path, method: req.method, body: req.body ? await req.json() : null });
      for (const key of ["origin", "authorization", "cookie"]) if (req.headers.has(key)) credentials.push(key);
      if (overrides[path]) return overrides[path];
      if (path === "/api/runner/claim") return Response.json({ ...claim, provider });
      if (path === "/local/api/tags") return Response.json({ models: [...remote, first, model] });
      if (path === "/local/api/chat")
        return Response.json({ done: true, message: { role: "assistant", content: output } });
      if (path === "/api/runner/complete") return Response.json({ ok: true });
      return new Response(null, { status: 404 });
    },
  });
  let transcript = "";
  const decoder = new TextDecoder();
  let cursor = 0;
  const child = Bun.spawn([process.execPath, "--preload", join(dir, "loopback.js"), runner, app.url.origin], {
    cwd: dir,
    env: { PATH: dir, HOME: dir, HTTP_PROXY: "http://127.0.0.1:1" },
    timeout: 3000,
    killSignal: "SIGKILL",
    terminal: {
      data(tty, chunk) {
        transcript += decoder.decode(chunk, { stream: true }).replaceAll("\r", "");
        const step = steps[0];
        if (!step) return;
        const match = transcript.slice(cursor).match(step[0]);
        if (!match) return;
        steps.shift();
        cursor = transcript.length;
        tty.write(typeof step[1] === "string" ? step[1] : step[1](match));
      },
    },
  });
  const status = await child.exited;
  child.terminal?.close();
  expect(child.signalCode).toBeNull();
  expect(steps).toHaveLength(0);
  expect(transcript).not.toContain(code);
  expect(transcript).not.toContain(receipt);
  expect(credentials).toEqual([]);
  expect(await Bun.file(join(dir, "launched")).exists()).toBeFalse();
  return { calls, transcript, status };
}

const start = { method: "POST", path: "/api/runner/claim", body: { code } };
const complete = { method: "POST", path: "/api/runner/complete", body: { receipt, text: output } };
const tags = { method: "GET", path: "/local/api/tags", body: null };

test.each(["codex", "claude"])("%s uses manual transfer and uploads only the reviewed text", async (provider) => {
  const result = await play(provider, [pasteCode, approve, paste, approve]);
  expect(result.status).toBe(0);
  expect(result.transcript).toContain(provider);
  expect(result.transcript).toContain(input);
  expect(result.transcript).toContain(output);
  expect(result.calls).toEqual([start, complete]);
});

test("Ollama receives only the reviewed input on the chosen installed model", async () => {
  const result = await play("ollama", [pasteCode, choose, approve, approve]);
  expect(result.status).toBe(0);
  expect(result.transcript).toContain(model.name);
  expect(result.transcript).toContain(output);
  expect(result.calls).toEqual([
    start,
    tags,
    {
      method: "POST",
      path: "/local/api/chat",
      body: {
        model: model.name,
        messages: [{ role: "user", content: input }],
        stream: false,
        options: { num_predict: expect.any(Number) },
      },
    },
    complete,
  ]);
});

test("declining the input blocks inference; declining the draft blocks upload", async () => {
  const refused = await play("ollama", [pasteCode, choose, decline]);
  expect(refused.transcript).toContain(input);
  expect(refused.calls).toEqual([start, tags]);
  const discarded = await play("claude", [pasteCode, approve, paste, decline]);
  expect(discarded.transcript).toContain(output);
  expect(discarded.calls).toEqual([start]);
});

test("cloud tags and local aliases to remote models are never offered", async () => {
  const result = await play("ollama", [pasteCode], { "/local/api/tags": Response.json({ models: remote }) });
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([start, tags]);
});

test("rejects a malformed hidden code before making any requests", async () => {
  const result = await play("claude", [[pasteCode[0], `${code}!\r`]]);
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([]);
});

test("refuses oversized drafts and Ollama tool calls instead of uploading partial text", async () => {
  const tooLong = await play("claude", [pasteCode, approve, [paste[0], `${"x".repeat(4001)}\x04`]]);
  expect(tooLong.status).toBe(1);
  expect(tooLong.calls).toEqual([start]);
  const withTool = await play("ollama", [pasteCode, choose, approve], {
    "/local/api/chat": Response.json({
      done: true,
      message: { role: "assistant", content: output, tool_calls: [{ function: { name: "example" } }] },
    }),
  });
  expect(withTool.status).toBe(1);
  expect(withTool.calls.map((call) => call.path)).toEqual([start.path, tags.path, "/local/api/chat"]);
});

test("rejects terminal control sequences without rendering or forwarding them", async () => {
  const control = "\x1b]52;c;abcd\x07";
  const result = await play("codex", [pasteCode], { "/api/runner/claim": Response.json({ ...claim, input: control }) });
  expect(result.status).toBe(1);
  expect(result.transcript).not.toContain(control);
  expect(result.calls).toEqual([start]);
});

test("never forwards a code through a redirect or retries an uncertain upload", async () => {
  const redirected = await play("codex", [pasteCode], {
    "/api/runner/claim": new Response(null, { status: 307, headers: { location: "/other" } }),
  });
  expect(redirected.status).toBe(1);
  expect(redirected.calls).toEqual([start]);
  const failed = await play("codex", [pasteCode, approve, paste, approve], {
    "/api/runner/complete": new Response(receipt, { status: 503 }),
  });
  expect(failed.status).toBe(1);
  expect(failed.calls).toEqual([start, complete]);
});
