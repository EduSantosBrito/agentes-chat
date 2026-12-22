import { z } from "zod";
import { destroy, json, policy, request, sandboxId, ttlSeconds } from "./boat-api";

export type Connection = { key: string; environment: string; profile: string };
type Environment = { name: string; version: number };
type Prompted = { sandboxId: string; promptId: string; conversationId: string };

/** The parts of a start, in order. `revalidation` is the caller's own last check before the paid prompt. */
export type Stage = "environment" | "creation" | "sandbox" | "network" | "revalidation" | "prompt";

/** The only names from Boat's replies that may reach a log. Any other one, such as a key Boat made up, is "other". */
const fieldNames = [
  "ok",
  "type",
  "id",
  "environments",
  "environments.id",
  "environments.name",
  "environments.latestVersionId",
  "environments.safeForThirdParties",
  "environments.proxyAiCredentials",
  "environments.credentialProfileId",
  "environments.envContents",
  "environments.secretFiles",
  "environments.selectedRepositories",
  "environments.network",
  "environments.network.mode",
  "environments.network.inbound",
  "environments.network.inboundAllow",
  "environments.versions",
  "environments.versions.id",
  "environments.versions.versionNumber",
  "sandbox",
  "sandbox.id",
  "sandbox.state",
  "sandbox.environmentId",
  "sandbox.environmentVersion",
  "sandbox.visibility",
  "sandbox.holdsCreatorLogins",
  "sandbox.snapshots",
  "sandbox.monitoring",
  "sandbox.ttlSeconds",
  "sandbox.archiveAfter",
  "sandbox.labels",
  "sandbox.labels.agentes",
  "network",
  "network.mode",
  "network.inbound",
  "network.inboundAllow",
  "network.status",
  "network.apiBound",
  "promptId",
  "conversationId",
  "provider",
  "promptRun",
  "promptRun.promptId",
  "promptRun.sandboxId",
  "promptRun.conversationId",
  "promptRun.status",
  "promptRun.done",
  "other",
] as const;
type Field = (typeof fieldNames)[number];

/** Why a step failed, in our own words and numbers. */
export type Fault =
  /** No reply in time, or no reply at all. Boat may still have done what we asked. */
  | { cause: "timeout" | "unreachable" }
  /** A reply other than 2xx, or one that is not JSON of a normal size. */
  | { cause: "status" | "unreadable"; httpStatus: number }
  /** A reply that says something else than the check needs, or leaves it out. */
  | { cause: "invalid"; httpStatus: number; fields: Field[] }
  /** Nothing was wrong, but these were not settled when the wait ended. */
  | { cause: "unconfirmed"; fields: Field[] }
  /** The caller's own: the agent is gone, too little time is left, or our database failed. */
  | { cause: "withdrawn" | "late" | "internal" };

// The replies to a creation that prove no sandbox was made, as in `provision`. Any other failure leaves it unknown.
const refusals = [400, 401, 402, 403, 429];

/** Boat's own words can quote a prompt or a credential, so an error names only the step and its `Fault`. */
export class BoatError extends Error {
  constructor(
    readonly step: Stage | "status" | "reply",
    readonly fault: Fault,
  ) {
    super(`Boat did not confirm: ${step} (${fault.cause})`);
  }

  /** The only failure after a creation request that proves there is no sandbox to delete. */
  get refusedSandbox() {
    return this.step === "creation" && this.fault.cause === "status" && refusals.includes(this.fault.httpStatus);
  }
}

const readyForMs = 30_000;
// Boat can take longer than a command job waits for it. No prompt leaves until it confirms.
const enforcedForMs = 20_000;
// Slow enough that both waits together stay under 30 requests.
const pollMs = 2000;
// The last request of a wait leaves this long before its end, so that a late confirmation still counts.
const lastPollMs = 400;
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
/** Closed, and passing nothing but this profile's proxied credentials. */
const dedicated = (profile: string) =>
  z.object({
    environments: z.tuple([
      z.object({
        safeForThirdParties: z.literal(true),
        proxyAiCredentials: z.literal(true),
        credentialProfileId: z.string().refine((id) => id !== "" && id === profile),
        envContents: z.string().refine((contents) => contents.trim() === ""),
        secretFiles: nothing,
        selectedRepositories: nothing.optional(),
        // "Safe for third parties" does not limit the network, so the environment has to.
        network: z.object({ mode: z.literal("deny"), inbound: z.literal("boat-only"), inboundAllow: nothing }),
      }),
    ]),
  });

const created = (runId: string) =>
  z.object({
    ok: z.literal(true),
    type: z.literal("sandbox.created"),
    sandbox: z.object({ id: sandboxId, labels: z.object({ agentes: z.literal(runId) }).optional() }),
  });
const starting = ["init", "provisioning", "provisioned", "cloning"];
const stateOf = (id: string) =>
  z.object({ ok: z.literal(true), sandbox: z.object({ id: z.literal(id), state: z.string() }) });
/** Creation takes an environment by name, so only the running sandbox proves which environment it got. */
const ready = (environment: string, version: number, runId: string) =>
  z.object({
    sandbox: z.object({
      state: z.enum(["ready", "idle", "running"]),
      environmentId: z.literal(environment),
      environmentVersion: z.literal(version),
      // Null on a personal sandbox, which only its creator can use.
      visibility: z.literal("private").nullable(),
      holdsCreatorLogins: z.literal(false),
      snapshots: z.literal(false),
      monitoring: z.literal(false),
      ttlSeconds: z.literal(ttlSeconds),
      archiveAfter: z.iso.datetime({ offset: true }).refine((at) => {
        const remaining = Date.parse(at) - Date.now();
        return remaining > 0 && remaining <= (ttlSeconds + 10) * 1000;
      }),
      labels: z.object({ agentes: z.literal(runId) }),
    }),
  });

const promptRun = z.object({
  promptId: opaqueId,
  sandboxId,
  conversationId: z.uuid(),
  status: z.enum(["sending", "queued", "running", "finished", "failed", "interrupted"]),
  done: z.boolean(),
});
const queued = (id: string) =>
  z
    .object({
      ok: z.literal(true),
      type: z.literal("prompt.queued"),
      id: z.literal(id),
      promptId: opaqueId,
      conversationId: z.uuid(),
      provider: z.literal("codex"),
      promptRun: promptRun.extend({ sandboxId: z.literal(id) }),
    })
    .superRefine(({ promptRun: run, ...reply }, { addIssue }) => {
      for (const name of ["promptId", "conversationId"] as const)
        if (run[name] !== reply[name]) addIssue({ code: "custom", path: ["promptRun", name] });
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

type Reply = { httpStatus: number; body: unknown };

async function ask(step: BoatError["step"], ...args: Parameters<typeof request>): Promise<Reply> {
  let httpStatus: number | undefined;
  let body: unknown = null;
  try {
    const response = await request(...args);
    httpStatus = response.status;
    if (response.ok) body = await json(response);
    else await response.body?.cancel();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new BoatError(step, { cause: "timeout" });
    if (httpStatus === undefined) throw new BoatError(step, { cause: "unreachable" });
  }
  if (httpStatus < 200 || httpStatus > 299) throw new BoatError(step, { cause: "status", httpStatus });
  if (body === null) throw new BoatError(step, { cause: "unreadable", httpStatus });
  return { httpStatus, body };
}

function check<T>(step: BoatError["step"], schema: z.ZodType<T>, { httpStatus, body }: Reply): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.map(({ path }): Field => {
    const name = path.filter((part) => typeof part === "string").join(".");
    return fieldNames.find((known) => known === name) ?? "other";
  });
  throw new BoatError(step, { cause: "invalid", httpStatus, fields: [...new Set(fields)] });
}

const call = async <T>(step: BoatError["step"], schema: z.ZodType<T>, ...args: Parameters<typeof request>) =>
  check(step, schema, await ask(step, ...args));

/**
 * Asks again until `read` finds nothing left to wait for. Whatever it throws ends the wait at once.
 * No request outlives the wait, and a confirmation that comes after it does not count.
 */
async function settle(stage: Stage, forMs: number, requestMs: number, read: (timeout: number) => Promise<Field[]>) {
  const deadline = Date.now() + forMs;
  let waiting: Field[] = [];
  for (let left = forMs; left > 0; left = deadline - Date.now()) {
    const timeout = Math.min(requestMs, left);
    const fields = await read(timeout).catch((error: unknown) => {
      // The wait ended, not Boat's time to answer. What it said last tells more.
      if (timeout < requestMs && error instanceof BoatError && error.fault.cause === "timeout") return waiting;
      throw error;
    });
    const rest = deadline - Date.now();
    if (fields.length === 0 && rest > 0) return;
    if (fields.length > 0) waiting = fields;
    const pause = Math.min(pollMs, rest - lastPollMs);
    if (pause <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  throw new BoatError(stage, { cause: "unconfirmed", fields: waiting });
}

const post = (body: object, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/** The environment by its id, only while it is closed and passes nothing but this profile's proxied credentials. */
export async function dedicatedEnvironment({ key, environment, profile }: Connection): Promise<Environment> {
  const reply = await ask("environment", key, "/environments?include=inboundAllow", 4000);
  const listed = check("environment", environments, reply);
  const own = listed.environments.filter(({ id }) => id === environment);
  check("environment", dedicated(profile), { ...reply, body: { environments: own } });
  const [found] = own;
  const version = found?.versions.find(({ id }) => id === found.latestVersionId)?.versionNumber;
  if (!found || version === undefined)
    throw new BoatError("environment", {
      cause: "invalid",
      httpStatus: reply.httpStatus,
      fields: ["environments.latestVersionId"],
    });
  return { name: found.name, version };
}

async function confirmSandbox({ key, environment }: Connection, id: string, runId: string, version: number) {
  await settle("sandbox", readyForMs, 3000, async (timeout) => {
    const reply = await ask("sandbox", key, `/sandboxes/${id}?include=environmentId`, timeout);
    const { sandbox } = check("sandbox", stateOf(id), reply);
    if (starting.includes(sandbox.state)) return ["sandbox.state"];
    check("sandbox", ready(environment, version, runId), reply);
    return [];
  });
}

/** Only Boat's word that the policy is enforced and the sandbox bound counts. Anything unsafe ends the wait at once. */
async function confirmNetwork(key: string, id: string) {
  await settle("network", enforcedForMs, 4000, async (timeout) => {
    const reply = await ask("network", key, `/sandboxes/${id}/network?include=inboundAllow`, timeout);
    const { status, apiBound } = check("network", policy, reply).network;
    if (apiBound === false)
      throw new BoatError("network", {
        cause: "invalid",
        httpStatus: reply.httpStatus,
        fields: ["network.apiBound"],
      });
    const open: Field[] = [];
    if (status !== "enforced") open.push("network.status");
    if (!apiBound) open.push("network.apiBound");
    return open;
  });
}

/**
 * Starts one Codex turn in a sandbox of its own. The sandbox is recorded before anything else can fail, and the
 * caller deletes it with `stopCodex` on every ending, including a throw. Neither request is ever sent twice.
 * Only an error with `refusedSandbox` proves that there is no sandbox to delete.
 * `confirm` runs after every check, right before the paid prompt. When it throws, no prompt is sent.
 */
export async function startCodex(
  connection: Connection,
  environment: Environment,
  runId: string,
  prompt: string,
  record: (sandboxId: string) => Promise<void>,
  confirm: () => Promise<void>,
): Promise<Prompted> {
  const { key } = connection;
  const { sandbox } = await call(
    "creation",
    created(runId),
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
  await record(sandbox.id);
  await confirmSandbox(connection, sandbox.id, runId, environment.version);
  await confirmNetwork(key, sandbox.id);
  await confirm();
  const { promptId, conversationId } = await call(
    "prompt",
    queued(sandbox.id),
    key,
    `/sandboxes/${sandbox.id}/prompt`,
    10_000,
    post({ provider: "codex", new: true, prompt }),
  );
  return { sandboxId: sandbox.id, promptId, conversationId };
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
    "status",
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
