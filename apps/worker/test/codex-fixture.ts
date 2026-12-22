import { type Request, Response } from "miniflare";
import { z } from "zod";
import type { Connection } from "../src/codex-boat";
import { codexPins } from "../src/codex-config";

export const connection: Connection = { key: "test-boat-service-credential", ...codexPins };

const creation = z.strictObject({
  type: z.literal("small"),
  environment: z.literal("chat"),
  visibility: z.literal("private"),
  snapshots: z.literal(false),
  monitoring: z.literal(false),
  ttlSeconds: z.literal(120),
  failFast: z.literal(true),
  labels: z.strictObject({ agentes: z.uuid() }),
});
const prompting = z.strictObject({ provider: z.literal("codex"), new: z.literal(true), prompt: z.string().min(1) });

const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
const refuse = (status: number) => Response.json({ ok: false, type: "sandbox.error", status }, { status });

/** An offline Boat account that holds one connection. It keeps its sandboxes in memory and answers every prompt. */
export function fakeCodex(onPrompt: (text: string) => void, { key, environment, profile }: Connection = connection) {
  const sandboxes = new Map<string, { labels: { agentes: string }; archiveAfter: string }>();
  const runs = new Map<string, { promptId: string; sandboxId: string; conversationId: string }>();
  let created = 0;
  // Boat leaves the inbound list out unless the request asks for it.
  const network = (url: URL) => ({
    mode: "deny",
    allow: [],
    inbound: "boat-only",
    ...(url.searchParams.get("include") === "inboundAllow" ? { inboundAllow: [] } : {}),
  });

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.headers.get("authorization") !== `Bearer ${key}` || request.headers.has("cookie")) return refuse(401);
    if (url.origin !== "https://boat.dev") return refuse(404);
    const route = `${request.method} ${url.pathname.replace("/api/v1", "")}`;

    if (route === "GET /environments") {
      return Response.json({
        ok: true,
        type: "environments.list",
        environments: [
          {
            id: environment,
            name: "chat",
            isDefault: false,
            latestVersionId: "version-3",
            safeForThirdParties: true,
            proxyAiCredentials: true,
            credentialProfileId: profile,
            envContents: "",
            secretFiles: [],
            selectedRepositories: [],
            network: network(url),
            versions: [{ id: "version-3", versionNumber: 3 }],
          },
        ],
      });
    }
    if (route === "POST /sandboxes") {
      const body = creation.safeParse(await request.json());
      if (!body.success || request.headers.get("idempotency-key") !== body.data.labels.agentes) return refuse(400);
      const id = `bx_2345678${alphabet[created++ % alphabet.length]}`;
      const { labels, ttlSeconds } = body.data;
      const archiveAfter = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      sandboxes.set(id, { labels, archiveAfter });
      return Response.json(
        {
          ok: true,
          type: "sandbox.created",
          status: "provisioning",
          ttlSeconds,
          sandbox: { id, state: "provisioning", labels, archiveAfter },
        },
        { status: 202 },
      );
    }
    if (route === "GET /sandboxes") {
      const label = url.searchParams.get("label");
      const found = [...sandboxes].filter(([, { labels }]) => label === `agentes=${labels.agentes}`);
      return Response.json({
        ok: true,
        type: "sandbox.list",
        sandboxes: found.map(([id, { labels }]) => ({ id, labels })),
      });
    }

    const [, id = "", rest = ""] = /^\w+ \/sandboxes\/(\w+)(.*)$/.exec(route) ?? [];
    const sandbox = sandboxes.get(id);
    if (!sandbox) return refuse(404);
    if (request.method === "DELETE" && rest === "") {
      if (request.headers.get("x-ascii-confirm-delete") !== id) return refuse(409);
      sandboxes.delete(id);
      return Response.json({ ok: true, type: "sandbox.deleting" }, { status: 202 });
    }
    if (request.method === "POST" && rest === "/prompt") {
      const body = prompting.safeParse(await request.json());
      if (!body.success) return refuse(400);
      onPrompt(body.data.prompt);
      const run = { promptId: `prompt_${crypto.randomUUID()}`, sandboxId: id, conversationId: crypto.randomUUID() };
      runs.set(run.promptId, run);
      return Response.json(
        {
          ok: true,
          type: "prompt.queued",
          id,
          promptId: run.promptId,
          conversationId: run.conversationId,
          promptRun: { id: run.promptId, ...run, status: "queued", done: false },
          status: "queued",
          provider: "codex",
        },
        { status: 202 },
      );
    }
    if (request.method !== "GET") return refuse(404);
    if (rest === "") {
      return Response.json({
        ok: true,
        type: "sandbox.info",
        sandbox: {
          id,
          state: "ready",
          ...sandbox,
          environment: "chat",
          environmentVersion: 3,
          ...(url.searchParams.get("include") === "environmentId" ? { environmentId: environment } : {}),
          visibility: null,
          holdsCreatorLogins: false,
          snapshots: false,
          monitoring: false,
          ttlSeconds: 120,
        },
      });
    }
    if (rest === "/network") {
      return Response.json({
        ok: true,
        type: "network.info",
        network: { ...network(url), status: "enforced", apiBound: true, source: "environment" },
      });
    }
    const run = runs.get(rest.replace("/prompts/", ""));
    if (run?.sandboxId === id) {
      return Response.json({
        ok: true,
        type: "prompt.run",
        id,
        promptRun: { id: run.promptId, ...run, status: "finished", done: true },
      });
    }
    if (rest === "/events") {
      const conversation = url.searchParams.get("conversation");
      const replies = [...runs.values()].filter((run) => run.sandboxId === id && run.conversationId === conversation);
      return Response.json({
        ok: true,
        type: "events.list",
        id,
        events: replies.map(({ promptId, conversationId }) => ({
          id: `response_${promptId}`,
          type: "response",
          timestamp: 1780347065650,
          taskId: promptId,
          conversationId,
          data: { content: "Codex test reply", is_reverted: false },
        })),
        pageInfo: { nextCursor: null, hasMore: false, limit: 10 },
      });
    }
    return refuse(404);
  };
}
