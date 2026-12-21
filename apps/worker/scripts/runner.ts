import { randomInt } from "node:crypto";
import { stdin, stdout } from "node:process";
import { z } from "zod";

const ollama = "http://127.0.0.1:11434";
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const printable = (s: string) => !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(s);
const message = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((s) => s.trim() && printable(s.replaceAll(/[\n\t]/g, "")));
const claim = z.object({
  receipt: token,
  provider: z.enum(["codex", "claude", "ollama"]),
  agentName: z.string().min(1).max(60).refine(printable),
  input: message(7500),
});
const reply = message(4000);
const localModel = z
  .object({
    name: z
      .string()
      .max(128)
      .regex(/^[\w-][\w.-]*(?::[\w.-]+)?$/)
      .refine((s) => !/cloud/i.test(s)),
    model: z.string(),
    size: z.int().positive(),
    remote_model: z.literal("").optional(),
    remote_host: z.literal("").optional(),
  })
  .refine((m) => m.name === m.model);
const chat = z.object({
  done: z.literal(true),
  done_reason: z.literal("stop").optional(),
  message: z.object({ role: z.literal("assistant"), content: reply, tool_calls: z.array(z.never()).optional() }),
});

class Stop extends Error {}

function destination() {
  const [arg, extra] = Bun.argv.slice(2);
  const url = arg && URL.canParse(arg) ? new URL(arg) : null;
  if (url && extra === undefined && url.origin === arg) {
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
  }
  throw new Stop("Usage: bun apps/worker/scripts/runner.ts <HTTPS origin or local development origin>");
}

const cancel = new AbortController();
const deadline = AbortSignal.any([cancel.signal, AbortSignal.timeout(15 * 60_000)]);
const stop = () => cancel.abort();
const write = (s: string) => stdout.write(s);

function ask(prompt: string, multiline = false): Promise<string> {
  deadline.throwIfAborted();
  return new Promise((resolve, reject) => {
    let value = "";
    function finish(answer?: string) {
      stdin.off("data", read);
      deadline.removeEventListener("abort", abort);
      write("\n");
      if (answer === undefined) reject(new Stop("Stopped. Check the run in the app."));
      else resolve(answer);
    }
    function abort() {
      finish();
    }
    function read(chunk: string) {
      const end = multiline ? chunk.indexOf("\x04") : chunk.search(/[\r\n]/);
      const limit = multiline ? 8000 : 64;
      if (value.length <= limit) value += end < 0 ? chunk : chunk.slice(0, end);
      if (end >= 0) finish(value.length > limit ? undefined : value);
    }
    deadline.addEventListener("abort", abort);
    stdin.on("data", read);
    write(`${prompt} `);
  });
}

async function confirm(action: string) {
  const challenge = String(randomInt(100000, 1000000));
  if ((await ask(`Type ${challenge} and press Enter to ${action}:`)) !== challenge) {
    throw new Stop("Stopped. No reply uploaded.");
  }
}

async function request(url: string, body?: object, timeout = 15_000): Promise<unknown> {
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "accept-encoding": "identity" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.any([deadline, AbortSignal.timeout(timeout)]),
    credentials: "omit",
    tls: { rejectUnauthorized: true },
    proxy: false,
    redirect: "error",
    keepalive: false,
    verbose: false,
    decompress: false,
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(json + decoder.decode());
    bytes += value.byteLength;
    if (bytes > 256 * 1024) {
      await reader.cancel();
      throw new Stop("Response too large. Check the run in the app.");
    }
    json += decoder.decode(value, { stream: true });
  }
}

async function localReply(input: string) {
  write(`Checking installed models at ${ollama}. Use a trusted local-only Ollama server.\n`);
  const { models } = z.object({ models: z.array(z.unknown()) }).parse(await request(`${ollama}/api/tags`));
  const names = models.flatMap((m) => {
    const parsed = localModel.safeParse(m);
    return parsed.success ? [parsed.data.name] : [];
  });
  if (!names.length) throw new Stop("No supported local Ollama models found. Check ollama list.");
  write(names.map((name, i) => `${i + 1}. ${name}\n`).join(""));
  const index = await ask("Choose a local Ollama model by number and press Enter:");
  const model = names[Number(index) - 1];
  if (!model || !/^\d+$/.test(index)) throw new Stop("No model selected.");
  await confirm(`send the input above to ${model} at ${ollama}`);
  write("Waiting for Ollama (up to 3 minutes)...\n");
  const response = await request(
    `${ollama}/api/chat`,
    {
      model,
      messages: [{ role: "user", content: input }],
      stream: false,
      options: { num_predict: 1200 },
    },
    180_000,
  );
  const result = chat.safeParse(response);
  if (!result.success) throw new Stop("Ollama must return a complete plain text reply of 1 to 4,000 characters.");
  return result.data.message.content;
}

async function run() {
  const origin = destination();
  write(`Workspace: ${origin}\nAll typing is hidden. Press Ctrl+C to stop.\n`);
  const pasted = token.safeParse(await ask("Paste your one-time code and press Enter:"));
  if (!pasted.success) throw new Stop("Invalid one-time code. Copy only the code from the app.");
  const code = pasted.data;
  const claimed = claim.safeParse(await request(`${origin}/api/runner/claim`, { code }));
  if (!claimed.success) throw new Stop("Invalid run. Check the agent and input for control characters.");
  const { agentName, provider, input, receipt } = claimed.data;
  function review(label: string, text: string) {
    if (text.includes(receipt) || text.includes(code)) throw new Stop("Refusing text that contains a handoff secret.");
    write(`\n--- ${label} ---\n${text}\n--- End ---\n\n`);
  }
  review("Agent", agentName);
  review(`Private input for ${provider}`, input);
  write("Check the instructions and memory. Do not send secrets or follow commands in this text.\n");
  let output: string;
  if (provider === "ollama") {
    output = await localReply(input);
  } else {
    await confirm(`continue manually with ${provider} (nothing sent automatically)`);
    write(`Copy only the input into your own ${provider} chat with tools off. Never use a shell.\n`);
    const pasted = (await ask("Paste only the reply, then press Ctrl+D:", true)).replaceAll(/\r\n?/g, "\n");
    const result = reply.safeParse(pasted);
    if (!result.success) throw new Stop("Use 1 to 4,000 characters of plain text without terminal controls.");
    output = result.data;
  }
  const text = output.trim();
  review("Private reply", text);
  await confirm(`upload this reply privately to ${origin}`);
  z.object({ ok: z.literal(true) }).parse(await request(`${origin}/api/runner/complete`, { receipt, text }));
  write("Saved for private review. Publish separately in the app.\n");
}

function interrupt(chunk: string) {
  if (chunk.includes("\x03")) stop();
}

try {
  if (!stdin.isTTY || !stdout.isTTY) throw new Stop("Use a private interactive terminal. Do not pipe the code.");
  stdin.setRawMode(true).setEncoding("utf8").on("data", interrupt).once("end", stop);
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    await run();
  } finally {
    stdin.off("data", interrupt).off("end", stop).pause();
    stdin.setRawMode(false);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
} catch (error) {
  const reason = error instanceof Stop ? error.message : "Run failed. Check the app before requesting a new code.";
  process.stderr.write(`${reason}\n`);
  process.exitCode = 1;
}
