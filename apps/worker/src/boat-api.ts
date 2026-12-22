import { z } from "zod";

export const sandboxId = z
  .string()
  .regex(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/)
  .brand<"SandboxId">();
type SandboxId = z.infer<typeof sandboxId>;
export type Reservation = { runId: string; sandboxId: SandboxId | null; createdAt: number };
export const ttlSeconds = 120;
const isolation = {
  type: "small",
  visibility: "private",
  noEnv: true,
  snapshots: false,
  monitoring: false,
  ttlSeconds,
  failFast: true,
};

const created = z.object({
  ok: z.literal(true),
  type: z.literal("sandbox.created"),
  sandbox: z.object({ id: sandboxId, labels: z.object({ agentes: z.string() }).optional() }),
});
const ephemeral = z.object({
  ttlSeconds: z.literal(ttlSeconds),
  sandbox: z.object({
    archiveAfter: z.iso.datetime({ offset: true }),
    snapshots: z.literal(false),
    monitoring: z.literal(false),
    visibility: z.literal("private").nullish(),
    holdsCreatorLogins: z.literal(false).optional(),
  }),
});
export const policy = z.object({
  ok: z.literal(true),
  type: z.literal("network.info"),
  network: z.object({
    mode: z.literal("deny"),
    inbound: z.literal("boat-only"),
    inboundAllow: z.tuple([]),
    status: z.enum(["enforced", "pending"]),
    apiBound: z.boolean().nullable(),
  }),
});
const finished = z.object({
  ok: z.literal(true),
  type: z.literal("command.finished"),
  success: z.boolean(),
  exitCode: z.int().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
});
const list = z.object({
  ok: z.literal(true),
  type: z.literal("sandbox.list"),
  sandboxes: z.array(z.object({ id: sandboxId, labels: z.object({ agentes: z.string() }) })),
});

export function request(key: string, path: string, timeout: number, init: RequestInit = {}) {
  return fetch(`https://boat.dev/api/v1${path}`, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
    headers: { ...init.headers, Authorization: `Bearer ${key}` },
  });
}

export async function json(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let remaining = 256 * 1024;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return JSON.parse(body + decoder.decode());
    remaining -= chunk.value.byteLength;
    if (remaining < 0) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
}

type Provision = { kind: "created" | "unsafe"; id: SandboxId } | { kind: "rejected" | "unknown"; id: null };

export async function provision(key: string, runId: string, mode: "deny" | "standard"): Promise<Provision> {
  const network = mode === "standard" ? undefined : { mode: "deny", inbound: "boat-only", inboundAllow: [] };
  const response = await request(key, "/sandboxes", 4000, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": runId },
    body: JSON.stringify({ ...isolation, network, labels: { agentes: runId } }),
  });
  if ([400, 401, 402, 403, 429].includes(response.status)) {
    await response.body?.cancel();
    return { kind: "rejected", id: null };
  }
  const body = await json(response);
  const result = created.safeParse(body);
  if (!result.success) return { kind: "unknown", id: null };
  const { id, labels } = result.data.sandbox;
  if (labels && labels.agentes !== runId) return { kind: "unknown", id: null };
  const limits = ephemeral.safeParse(body);
  if (!limits.success) return { kind: "unsafe", id };
  const remaining = Date.parse(limits.data.sandbox.archiveAfter) - Date.now();
  return { kind: remaining > 0 && remaining <= (ttlSeconds + 10) * 1000 ? "created" : "unsafe", id };
}

export async function isolated(key: string, id: SandboxId) {
  const deadline = Date.now() + 5000;
  do {
    const response = await request(key, `/sandboxes/${id}/network?include=inboundAllow`, 2000);
    const result = policy.safeParse(await json(response));
    if (!result.success) return false;
    const { status, apiBound } = result.data.network;
    if (apiBound === false) return false;
    if (status === "enforced" && apiBound) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  return false;
}

export type Result = { status: "succeeded" | "failed"; output: string };

export async function execute(key: string, id: SandboxId, command: string): Promise<Result> {
  const response = await request(key, `/sandboxes/${id}/commands`, 13000, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, timeoutSeconds: 10 }),
  });
  const result = finished.parse(await json(response));
  const bytes = new Uint8Array(8192);
  const text = [result.stdout, result.stderr].filter(Boolean).join("\n").replaceAll("\0", "�");
  const { written } = new TextEncoder().encodeInto(text, bytes);
  return {
    status: result.success && result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed",
    output: new TextDecoder().decode(bytes.subarray(0, written)),
  };
}

async function findSandbox(key: string, runId: string) {
  const response = await request(key, `/sandboxes?label=${encodeURIComponent(`agentes=${runId}`)}`, 2500);
  const { sandboxes } = list.parse(await json(response));
  const [sandbox] = sandboxes;
  if (!sandbox) return null;
  if (sandboxes.length !== 1 || sandbox.labels.agentes !== runId) throw new Error("Ambiguous Boat sandbox");
  return sandbox.id;
}

export async function destroy(key: string, job: Reservation) {
  // An early empty lookup can race provisioning. A failed request never proves the slot is free.
  const pastDeadline = Date.now() >= job.createdAt + (ttlSeconds + 60) * 1000;
  const id = job.sandboxId ?? (await findSandbox(key, job.runId));
  if (!id) return pastDeadline;
  const response = await request(key, `/sandboxes/${id}`, 3000, {
    method: "DELETE",
    headers: { "X-Ascii-Confirm-Delete": id },
  });
  await response.body?.cancel();
  return response.status === 202 || (pastDeadline && response.status === 404);
}
