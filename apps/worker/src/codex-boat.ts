import { z } from "zod";
import { destroy, isolated, json, request, sandboxId, ttlSeconds } from "./boat-api";

export type Connection = { key: string; environment: string; profile: string };
type Environment = { name: string; version: number };
type Prompted = { sandboxId: string; promptId: string; conversationId: string };

// The replies to a creation that prove no sandbox was made, as in `provision`. Any other failure leaves it unknown.
const refusals = [400, 401, 402, 403, 429];
const readyForMs = 30_000;
const readyPollMs = 2000;
const opaqueId = z.string().regex(/^[\w-]{1,128}$/);

const environments = z.object({
  environments: z.array(
    z.object({
      id: z.string(),
      name: z.string().min(1),
      latestVersionId: z.string().nullable(),
      safeForThirdParties: z.boolean(),
      proxyAiCredentials: z.boolean().optional(),
      credentialProfileId: z.string().nullish(),
      envContents: z.string(),
      secretFiles: z.unknown(),
      selectedRepositories: z.unknown().optional(),
      network: z.unknown().optional(),
      versions: z.array(z.object({ id: z.string(), versionNumber: z.int() })),
    }),
  ),
});
const nothing = z.tuple([]);
// "Safe for third parties" does not limit the network, so the environment has to.
const closedNetwork = z.object({ mode: z.literal("deny"), inbound: z.literal("boat-only"), inboundAllow: nothing });

const created = z.object({
  ok: z.literal(true),
  type: z.literal("sandbox.created"),
  sandbox: z.object({ id: sandboxId, labels: z.object({ agentes: z.string() }).optional() }),
});
const starting = z.object({
  ok: z.literal(true),
  sandbox: z.object({ id: sandboxId, state: z.enum(["init", "provisioning", "provisioned", "cloning"]) }),
});
const ready = z.object({
  ok: z.literal(true),
  sandbox: z.object({
    id: sandboxId,
    state: z.enum(["ready", "idle", "running"]),
    environmentId: z.string(),
    environmentVersion: z.int(),
    // Null on a personal sandbox, which only its creator can use.
    visibility: z.literal("private").nullable(),
    holdsCreatorLogins: z.literal(false),
    snapshots: z.literal(false),
    monitoring: z.literal(false),
    ttlSeconds: z.literal(ttlSeconds),
    archiveAfter: z.iso.datetime({ offset: true }),
    labels: z.object({ agentes: z.string() }),
  }),
});

const promptRun = z.object({
  promptId: opaqueId,
  sandboxId,
  conversationId: z.uuid(),
  status: z.enum(["sending", "queued", "running", "finished", "failed", "interrupted"]),
  done: z.boolean(),
});
const queued = z.object({
  ok: z.literal(true),
  type: z.literal("prompt.queued"),
  id: sandboxId,
  promptId: opaqueId,
  conversationId: z.uuid(),
  provider: z.literal("codex"),
  promptRun,
});
const progress = z.object({ ok: z.literal(true), type: z.literal("prompt.run"), promptRun });
const events = z.object({
  ok: z.literal(true),
  type: z.literal("events.list"),
  id: sandboxId,
  events: z.array(
    z.object({
      type: z.literal("response"),
      timestamp: z.number(),
      taskId: z.string(),
      conversationId: z.string().nullish(),
      data: z.object({
        content: z.string().optional(),
        tools: z.array(z.unknown()).optional(),
        is_streaming: z.boolean().optional(),
        is_reverted: z.boolean().optional(),
      }),
    }),
  ),
});

/** Boat's own words can quote a prompt or a credential, so an error names only the step that failed. */
async function confirmed<T>(step: string, schema: z.ZodType<T>, response: Promise<Response>): Promise<T> {
  const body = await response.then(json).catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`Boat did not confirm: ${step}`);
  return parsed.data;
}

const call = <T>(step: string, schema: z.ZodType<T>, ...args: Parameters<typeof request>) =>
  confirmed(step, schema, request(...args));

const post = (body: object, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/** The environment by its id, only while it is closed and passes nothing but this profile's proxied credentials. */
export async function dedicatedEnvironment({ key, environment, profile }: Connection): Promise<Environment> {
  const listed = await call("environment", environments, key, "/environments?include=inboundAllow", 4000);
  const [found, ...others] = listed.environments.filter(({ id }) => id === environment);
  const version = found?.versions.find(({ id }) => id === found.latestVersionId)?.versionNumber;
  if (
    !found ||
    others.length > 0 ||
    version === undefined ||
    !profile ||
    found.credentialProfileId !== profile ||
    !found.safeForThirdParties ||
    !found.proxyAiCredentials ||
    found.envContents.trim() !== "" ||
    !nothing.safeParse(found.secretFiles).success ||
    !nothing.optional().safeParse(found.selectedRepositories).success ||
    !closedNetwork.safeParse(found.network).success
  )
    throw new Error("The Boat environment is not dedicated to proxied chat");
  return { name: found.name, version };
}

/** Creation takes an environment by name, so only the running sandbox proves which environment it got. */
async function confirmSandbox(connection: Connection, id: string, runId: string, version: number) {
  const deadline = Date.now() + readyForMs;
  for (;;) {
    const state = await call(
      "sandbox isolation",
      z.union([ready, starting]),
      connection.key,
      `/sandboxes/${id}?include=environmentId`,
      3000,
    );
    if (state.sandbox.id !== id) throw new Error("Boat answered for another sandbox");
    if ("environmentId" in state.sandbox) {
      const { environmentId, environmentVersion, labels, archiveAfter } = state.sandbox;
      const remaining = Date.parse(archiveAfter) - Date.now();
      if (
        environmentId !== connection.environment ||
        environmentVersion !== version ||
        labels.agentes !== runId ||
        remaining <= 0 ||
        remaining > (ttlSeconds + 10) * 1000
      )
        throw new Error("The Boat sandbox does not match its connection");
      return;
    }
    if (Date.now() + readyPollMs >= deadline) throw new Error("The Boat sandbox did not start in time");
    await new Promise((resolve) => setTimeout(resolve, readyPollMs));
  }
}

/**
 * Starts one Codex turn in a sandbox of its own. The sandbox is recorded before anything else can fail, and the
 * caller deletes it with `stopCodex` on every ending, including a throw. Neither request is ever sent twice.
 * Only "refused" proves that there is no sandbox to delete.
 * `confirm` runs after every check, right before the paid prompt. When it throws, no prompt is sent.
 */
export async function startCodex(
  connection: Connection,
  environment: Environment,
  runId: string,
  prompt: string,
  record: (sandboxId: string) => Promise<void>,
  confirm: () => Promise<void>,
): Promise<Prompted | "refused"> {
  const { key } = connection;
  const creation = request(
    key,
    "/sandboxes",
    8000,
    post(
      {
        type: "small",
        environment: environment.name,
        visibility: "private",
        snapshots: false,
        monitoring: false,
        ttlSeconds,
        failFast: true,
        labels: { agentes: runId },
      },
      { "Idempotency-Key": runId },
    ),
  );
  const response = await creation.catch(() => null);
  if (response && refusals.includes(response.status)) {
    await response.body?.cancel();
    return "refused";
  }
  const { sandbox } = await confirmed("sandbox creation", created, creation);
  if (sandbox.labels && sandbox.labels.agentes !== runId) throw new Error("Boat created another sandbox");
  await record(sandbox.id);
  await confirmSandbox(connection, sandbox.id, runId, environment.version);
  if (!(await isolated(key, sandbox.id).catch(() => false))) throw new Error("Boat did not confirm: network isolation");
  await confirm();
  const reply = await call(
    "prompt",
    queued,
    key,
    `/sandboxes/${sandbox.id}/prompt`,
    10_000,
    post({ provider: "codex", new: true, prompt }),
  );
  const { promptId, conversationId } = reply;
  const ref = { sandboxId: sandbox.id, promptId, conversationId };
  if (reply.id !== sandbox.id || !matches(reply.promptRun, ref)) throw new Error("Boat queued another prompt");
  return ref;
}

function matches(run: z.infer<typeof promptRun>, ref: Prompted) {
  return run.sandboxId === ref.sandboxId && run.promptId === ref.promptId && run.conversationId === ref.conversationId;
}

export async function readCodex(
  { key }: Connection,
  ref: Prompted,
): Promise<{ status: "pending" | "failed" } | { status: "done"; text: string }> {
  const path = `/sandboxes/${encodeURIComponent(ref.sandboxId)}`;
  const { promptRun: run } = await call(
    "prompt status",
    progress,
    key,
    `${path}/prompts/${encodeURIComponent(ref.promptId)}`,
    4000,
  );
  if (!matches(run, ref)) throw new Error("Boat answered for another prompt");
  if (run.status === "failed" || run.status === "interrupted") return { status: "failed" };
  if (run.status !== "finished" || !run.done) return { status: "pending" };

  const query = new URLSearchParams({
    conversation: ref.conversationId,
    type: "response",
    sort: "desc",
    tools: "names",
    limit: "10",
  });
  const page = await call("reply", events, key, `${path}/events?${query}`, 5000);
  if (
    page.id !== ref.sandboxId ||
    page.events.some((event) => (event.conversationId ?? ref.conversationId) !== ref.conversationId)
  )
    throw new Error("Boat answered for another conversation");
  // Text before or beside the newest tool call is commentary. Until the text after it arrives, the reply is not here yet.
  const own = page.events.filter(
    ({ taskId, data }) =>
      taskId === ref.promptId && !data.is_reverted && (data.content?.trim() || data.tools?.length || data.is_streaming),
  );
  const newest = Math.max(...own.map(({ timestamp }) => timestamp));
  const last = own.filter(({ timestamp }) => timestamp === newest);
  const text = last[0]?.data.content?.trim();
  if (!text || last.some(({ data }) => data.tools?.length || data.is_streaming)) return { status: "pending" };
  return { status: "done", text };
}

/** True only once Boat confirms that no sandbox of this run is left. Anything unclear is false: ask again later. */
export async function stopCodex(
  { key }: Connection,
  ref: { runId: string; sandboxId: string | null; createdAt: number },
): Promise<boolean> {
  const id = sandboxId.nullable().safeParse(ref.sandboxId);
  if (!id.success) return false;
  return destroy(key, { ...ref, sandboxId: id.data }).catch(() => false);
}
